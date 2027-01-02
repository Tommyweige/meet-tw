"""Framework-free playground service: snap friends, solve the 集合點 or a route, keep recent runs.

``PlaygroundService`` owns the loaded caches (road graph, admin areas, places, meta)
and an in-memory LRU of the last ``MAX_RUNS`` successful runs. The HTTP layer in
``app.main`` only translates requests and errors.

Per-run node and edge indices (used by ``roads`` and ``playback``):
- node index = position in [region node ids ascending] + [virtual ids -1, -2, ...];
- edge index = position in [region edges not removed by the overlay, by edge id]
  + [overlay-added edges, by edge id].

``roads`` coordinates are rounded to ``COORD_DECIMALS`` (about 0.1 m) to keep the
whole-Taiwan payload small; distances are never rounded. ``roads_bundle`` and
``playback_bundle`` carry the same data in the compact v2 encoding of ``app.runcodec``
(coordinates on the same 1e-6 degree grid, distances in millimetres).

Searches run on ``app.algorithms.fast`` (the same search as ``Dijkstra``, compiled), one
thread per friend. A run keeps only their arrays; the full event trace behind ``events``
is rebuilt with the reference ``Dijkstra.generate_trace`` on first request.

A run's ``_cache`` keeps only the encoded bundles; the JSON debug endpoints rebuild their
dicts on each call. A solve keyed only by friend ids and positions (not names or colours)
reuses the run and takes the request's names and colours.

Threading: FastAPI calls these methods from a threadpool. ``_lock`` guards ``_runs``
(lookup, LRU order, insert and eviction) and is never held while solving or encoding;
each run's ``lock`` makes a bundle build once and orders it against renames.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import threading
from collections import OrderedDict
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import shapely

from app.algorithms.dijkstra import Dijkstra
from app.algorithms.fast import SearchGraph, SearchResult, search, warm_up
from app.algorithms.trace import Trace
from app.algorithms.weights import (
    route_speed_kmh,
    weighted_graph_view,
)
from app.graph.snap import (
    SnapOverlay,
    _Lines,
    _nearest_edge,
    road_name_at,
    snap_friends,
)
from app.graph.store import Region, RoadGraph
from app.local_suggest import (
    CANONICAL_LOCAL_CATEGORIES,
    attach_admin,
    collect_local_suggestions,
    has_exact_local_match,
    search_local_geocode,
)
from app.optimization.meeting_point import (
    FriendRoute,
    MeetingResult,
    UnreachableFriendsError,
    meeting_from_results,
)
from app.places.build import (
    cache_match_names,
    load_admin_areas,
    load_places,
    locate,
    nearest_places,
)
from app.places.google_text_search import GoogleProTextSearch
from app.places.rank import rank_shops
from app.places.shop_source import (
    GoogleShopSource,
    OsmShopSource,
    ShopQuery,
    ShopSource,
)
from app.run_bundles import (
    COORD_DECIMALS,
    encode_roads_bundle,
    gzip_bundle,
    playback_arrays,
    playback_payload,
    roads_payload,
)
from app.runcodec import encode_playback

MAX_RUNS = 10
ROAD_SNAP_THRESHOLD_M = 2000.0
MAX_SNAP_M = ROAD_SNAP_THRESHOLD_M
CHECK_RADIUS_M = ROAD_SNAP_THRESHOLD_M
BASE_BUFFER_M = 5000.0
RETRY_FACTOR = 4
DATA_SOURCE = "OpenStreetMap 台灣"
NOTES = ["未考慮轉彎限制", "結果只限分析區域內"]
NO_SHOP_MESSAGE = "這幾類沒有大家都到得了的店"
SHOP_CACHE_MESSAGE = "店家還沒對到道路，請重新執行預處理"
SHOP_TIE_NOTE = "依規則選出的店，可能有其他同樣公平的店"
CACHE_FILES = ("nodes.parquet", "edges.parquet", "admin_areas.parquet", "places.parquet",
               "meta.json")
ROUTE_COLOR = "#00E5FF"
ROUTE_NAMES = {"source": "起點", "target": "終點"}
DESTINATION_ID = "destination"  # snap id of a fixed destination (``solve_fixed``)
DESTINATION_NAME = "目的地"
PREPROCESS_HINT = "尚未載入道路資料，請先執行 python -u scripts/preprocess_osm.py 建立快取"

__all__ = [
    "CANONICAL_LOCAL_CATEGORIES",
    "CacheMissingError",
    "PlaygroundService",
    "RunNotFoundError",
    "has_exact_local_match",
    "load_service",
]

# Bundles are built in the background right after a run is stored.
_BUNDLE_POOL = ThreadPoolExecutor(max_workers=2, thread_name_prefix="bundle")
_log = logging.getLogger(__name__)

# The compiled search releases the GIL, so friends' searches run side by side.
_SEARCH_POOL = ThreadPoolExecutor(max_workers=min(10, os.cpu_count() or 1),
                                  thread_name_prefix="search")


class CacheMissingError(FileNotFoundError):
    """The cache directory lacks one of ``CACHE_FILES``."""


class RunNotFoundError(KeyError):
    """Unknown run id, or unknown friend id within a run."""


@dataclass(frozen=True)
class RegionOk:
    """A region solve completed with a final response payload."""

    response: dict


@dataclass(frozen=True)
class RegionRetry:
    """A region solve could not connect everyone; retry with a larger region."""

    unreachable: list[str]


RegionOutcome = RegionOk | RegionRetry


@dataclass
class _Run:
    run_id: str
    result: dict
    region: Region
    overlay: SnapOverlay
    index: _RunIndex
    searches: dict[str, SearchResult]
    friend_colors: dict[str, str]
    _traces: dict[str, Trace] = field(default_factory=dict)
    _cache: dict[str, bytes] = field(default_factory=dict)  # encoded bundles only
    lock: threading.RLock = field(default_factory=threading.RLock)

    def trace(self, friend_id: str) -> Trace:
        """The full event trace of one search, rebuilt with the reference ``Dijkstra``."""
        res = self.searches.get(friend_id)
        if res is None:
            raise RunNotFoundError(friend_id)
        with self.lock:
            if friend_id not in self._traces:
                adjacency = self.overlay.apply(self.region.adjacency())
                _, self._traces[friend_id] = Dijkstra().generate_trace(
                    adjacency, res.source, target=res.target, friend_id=friend_id
                )
            return self._traces[friend_id]

    def bundle(self, name: str, build: Callable[[], bytes]) -> bytes:
        """The cached bundle ``name``, built once by ``build()`` under this run's lock."""
        with self.lock:
            if name not in self._cache:
                self._cache[name] = build()
            return self._cache[name]

    def gzipped_bundle(self, name: str, build: Callable[[], bytes]) -> bytes:
        """The gzipped bundle ``name``, reusing cached raw bytes when present."""
        gz_name = f"{name}.gz"
        with self.lock:
            if gz_name not in self._cache:
                raw = self._cache.get(name)
                if raw is None:
                    raw = build()
                self._cache[gz_name] = gzip_bundle(raw)
            return self._cache[gz_name]

    def rename(self, friends: list[dict]) -> dict:
        """Take ``friends``' names and colours; returns a copy of the updated result."""
        with self.lock:
            by_id = {f["friend_id"]: f for f in friends}
            colors = {fid: by_id[fid]["color"] for fid in self.friend_colors}
            if colors != self.friend_colors:
                self.friend_colors = colors
                self._cache.pop("playback.bin", None)
                self._cache.pop("playback.bin.gz", None)
            friends_out = [
                {**f, "name": by_id[f["friend_id"]]["name"],
                 "color": by_id[f["friend_id"]]["color"]}
                for f in self.result["friends"]
            ]
            shops = [
                {**shop, "friends": [
                    {**leg, "name": by_id[leg["friend_id"]]["name"]} for leg in shop["friends"]
                ]}
                for shop in self.result.get("shops", [])
            ]
            self.result = {**self.result, "friends": friends_out, "shops": shops}
            return _copy_result(self.result)


def _copy_result(result: dict) -> dict:
    """A copy callers may change without touching the stored result (paths stay shared)."""
    out = {k: dict(v) if isinstance(v, dict) else v for k, v in result.items()}
    for k in ("friends", "nearby_places"):
        if k in out:
            out[k] = [dict(x) for x in out[k]]
    if "shops" in out:
        out["shops"] = [
            {**shop, "friends": [dict(leg) for leg in shop["friends"]]} for shop in out["shops"]
        ]
    return out


class _RunIndex:
    """Node / edge index maps for one run (see module docstring)."""

    def __init__(self, region: Region, overlay: SnapOverlay) -> None:
        g = region.graph
        self.real_ids = region.node_ids
        self.virtual_ids = np.array(sorted(overlay.virtual_nodes, reverse=True), dtype=np.int64)
        self.node_count = len(self.real_ids) + len(self.virtual_ids)

        kept = region.edge_ids
        if overlay.removed_edge_ids:
            removed = np.fromiter(overlay.removed_edge_ids, dtype=np.int64)
            kept = kept[~np.isin(kept, removed)]
        added = sorted(overlay.added_edges, key=lambda e: e["edge_id"])
        self.kept_edge_ids = kept
        self.added_edges = added
        added_ids = np.array([e["edge_id"] for e in added], dtype=np.int64)
        self.edge_ids = np.concatenate([kept, added_ids])
        size = max(g.max_edge_id + 1, int(added_ids.max()) + 1 if len(added_ids) else 0)
        self.edge_pos = np.full(size, -1, dtype=np.int64)
        self.edge_pos[self.edge_ids] = np.arange(len(self.edge_ids), dtype=np.int64)

        # The search graph uses these same node and edge positions.
        frm = np.concatenate([g.edge_from[kept],
                              np.array([e["from_node"] for e in added], dtype=np.int64)])
        to = np.concatenate([g.edge_to[kept],
                             np.array([e["to_node"] for e in added], dtype=np.int64)])
        length = np.concatenate([g.edge_length[kept],
                                 np.array([e["length_m"] for e in added], dtype=np.float64)])
        self.edge_lengths = length
        self.edge_scooter_ok = np.concatenate([
            g.edge_scooter_ok[kept],
            np.array([bool(e.get("scooter_ok", True)) for e in added], dtype=bool),
        ])
        added_time_car = np.array(
            [
                float(e["length_m"]) / (route_speed_kmh(e.get("highway"), "car") / 3.6)
                for e in added
            ],
            dtype=np.float64,
        )
        added_time_scooter = np.array(
            [
                float(e["length_m"]) / (route_speed_kmh(e.get("highway"), "scooter") / 3.6)
                if bool(e.get("scooter_ok", True))
                else np.inf
                for e in added
            ],
            dtype=np.float64,
        )
        self.edge_time_car = np.concatenate([g.edge_time_car_s[kept], added_time_car])
        self.edge_time_scooter = np.where(
            self.edge_scooter_ok,
            np.concatenate([g.edge_time_scooter_s[kept], added_time_scooter]),
            np.inf,
        )
        self.meeting_ok_mask = np.concatenate([
            g.node_meeting_ok[np.searchsorted(g.node_id, self.real_ids)],
            np.zeros(len(self.virtual_ids), dtype=bool),
        ])
        self.edge_from_index = self.node_index(frm)
        self.edge_to_index = self.node_index(to)
        self.graph = SearchGraph.build(
            np.concatenate([self.real_ids, self.virtual_ids]), self.edge_ids,
            self.edge_from_index, self.edge_to_index, length,
        )
        self._car_time_graph: SearchGraph | None = None
        self._scooter_time_graph: SearchGraph | None = None

    @property
    def car_time_graph(self) -> SearchGraph:
        if self._car_time_graph is None:
            self._car_time_graph = weighted_graph_view(self.graph, self.edge_time_car)
        return self._car_time_graph

    @property
    def scooter_time_graph(self) -> SearchGraph:
        if self._scooter_time_graph is None:
            self._scooter_time_graph = weighted_graph_view(self.graph, self.edge_time_scooter)
        return self._scooter_time_graph

    def path_length_m(self, edge_ids: list[int]) -> float:
        if not edge_ids:
            return 0.0
        pos = self.edge_pos[np.asarray(edge_ids, dtype=np.int64)]
        return float(self.edge_lengths[pos].sum())

    def path_duration_s(self, edge_ids: list[int], mode: str = "car") -> float:
        if not edge_ids:
            return 0.0
        pos = self.edge_pos[np.asarray(edge_ids, dtype=np.int64)]
        arr = self.edge_time_scooter if mode == "scooter" else self.edge_time_car
        return float(arr[pos].sum())

    def search(
        self,
        sources: dict[str, int],
        target: int | None = None,
        modes: dict[str, str] | None = None,
    ) -> dict[str, SearchResult]:
        """One search per friend (node ids), in parallel; stop at ``target`` when given."""
        pos = {fid: int(self.node_index(np.array([n]))[0]) for fid, n in sources.items()}
        stop = -1 if target is None else int(self.node_index(np.array([target]))[0])
        futures = {}
        for fid, p in pos.items():
            mode = modes.get(fid, "car") if modes else "car"
            g = self.scooter_time_graph if mode == "scooter" else self.car_time_graph
            futures[fid] = _SEARCH_POOL.submit(search, g, p, stop)
        return {fid: f.result() for fid, f in futures.items()}

    def node_index(self, ids: np.ndarray) -> np.ndarray:
        ids = np.asarray(ids, dtype=np.int64)
        out = np.empty(len(ids), dtype=np.int64)
        real = ids >= 0
        out[real] = np.searchsorted(self.real_ids, ids[real])
        # virtual_ids is -1, -2, ...: its negation is ascending.
        out[~real] = len(self.real_ids) + np.searchsorted(-self.virtual_ids, -ids[~real])
        return out

    def edge_index(self, ids: np.ndarray) -> np.ndarray:
        return self.edge_pos[np.asarray(ids, dtype=np.int64)]


def _quote_names(names: list[str]) -> str:
    return "「" + "、".join(names) + "」"


class PlaygroundService:
    def __init__(
        self,
        cache_dir: str | Path,
        *,
        google_search: GoogleProTextSearch | None = None,
    ) -> None:
        cache_dir = Path(cache_dir)
        missing = [f for f in CACHE_FILES if not (cache_dir / f).is_file()]
        if missing:
            raise CacheMissingError(f"missing {', '.join(missing)} in {cache_dir}")
        self.cache_dir = cache_dir
        self._google_search: GoogleProTextSearch | None = None
        self.graph = RoadGraph.load(cache_dir)
        self.admin_areas = load_admin_areas(cache_dir / "admin_areas.parquet")
        self.places = load_places(cache_dir / "places.parquet")
        cache_match_names(self.places)
        self._shop_sources: tuple[ShopSource, ...] = (OsmShopSource(self.places),)
        self.google_search = google_search
        self.meta = json.loads((cache_dir / "meta.json").read_text(encoding="utf-8"))
        self.data_version = str(self.meta.get("pbf_mtime_iso"))
        self._runs: OrderedDict[str, _Run] = OrderedDict()  # run_id (== request key) -> run
        self._lock = threading.RLock()
        warm_up()  # compile before searches run in parallel threads

    @property
    def google_search(self) -> GoogleProTextSearch | None:
        return self._google_search

    @google_search.setter
    def google_search(self, value: GoogleProTextSearch | None) -> None:
        self._google_search = value
        self._shop_sources = (
            (GoogleShopSource(value), OsmShopSource(self.places))
            if value is not None
            else (OsmShopSource(self.places),)
        )

    # --- status -----------------------------------------------------------------

    def status(self) -> dict:
        return {
            "loaded": True,
            "data_source": DATA_SOURCE,
            "data_version": self.data_version,
            "node_count": len(self.graph.node_id),
            "edge_count": len(self.graph.edge_length),
            "scooter_mask_available": bool(self.graph.has_scooter_mask),
        }

    def check_points(self, points: list[dict]) -> list[dict]:
        """Distance from each point to the nearest drivable road, and that road's island.

        Read-only: nothing is stored. A point with no road within ``CHECK_RADIUS_M``
        comes back not ok, with null snap fields.
        """
        graph = self.graph
        lines = _Lines(graph)
        out = []
        for point in points:
            lon, lat = float(point["lng"]), float(point["lat"])
            region = graph.region_for_points([(lon, lat)], CHECK_RADIUS_M)
            found = _nearest_edge(graph, region, lines, lon, lat, CHECK_RADIUS_M)
            if found is None or found[1] > CHECK_RADIUS_M:
                out.append({
                    "id": point["id"],
                    "ok": False,
                    "snap_distance_m": None,
                    "snapped_lng": None,
                    "snapped_lat": None,
                    "island": None,
                })
                continue
            edge_id, distance_m, _along, (snapped_lng, snapped_lat) = found
            out.append({
                "id": point["id"],
                "ok": distance_m <= MAX_SNAP_M,
                "snap_distance_m": round(float(distance_m), 1),
                "snapped_lng": snapped_lng,
                "snapped_lat": snapped_lat,
                "island": int(graph.component_of([graph.edge_from[edge_id]])[0]),
            })
        return out

    def suggest_places(
        self,
        q: str,
        center_lon: float,
        center_lat: float,
        viewbox: tuple[float, float, float, float] | None = None,
    ) -> list[dict]:
        """Ranked place suggestions, with the county and district of each point."""
        hits = collect_local_suggestions(
            self.admin_areas, self.places, q, center_lon, center_lat, viewbox
        )[:8]
        return attach_admin(self.admin_areas, hits)

    def search_local_geocode(
        self, q: str, center_lon: float, center_lat: float
    ) -> tuple[list[dict], bool]:
        """Up to 5 local geocode hits and whether an exact canonical match exists before capping."""
        return search_local_geocode(
            self.admin_areas, self.places, q, center_lon, center_lat, limit=5
        )

    def local_geocode(self, q: str, center_lon: float, center_lat: float) -> list[dict]:
        """Instant matches from the local cache (捷運, 區域, named places)."""
        results, _ = self.search_local_geocode(q, center_lon, center_lat)
        return results

    # --- solve ------------------------------------------------------------------

    def _solve_in_regions(
        self,
        ends: list[dict],
        points: list[tuple[float, float]],
        *,
        on_region: Callable[[Region, SnapOverlay, _RunIndex], RegionOutcome],
        unreachable_result: Callable[[list[str]], dict],
        modes: dict[str, str] | None = None,
        anchor: str | None = None,
    ) -> dict:
        """Snap ``ends`` and run ``on_region`` across progressively larger regions."""
        g = self.graph
        ids = [e["friend_id"] for e in ends]
        snap_inputs = [(e["friend_id"], p[0], p[1]) for e, p in zip(ends, points)]
        unreachable: list[str] = []
        for make_region in self._regions(points):
            region = make_region()
            overlay = snap_friends(
                g, region, snap_inputs, max_snap_m=MAX_SNAP_M, modes=modes
            )
            failed = [e for e in ends if not overlay.results[e["friend_id"]].ok]
            if failed:
                return self._snap_failed(failed, overlay)
            cut_off = self._other_islands(overlay, ids, anchor=anchor)
            if cut_off:
                unreachable = cut_off
                break
            index = _RunIndex(region, overlay)
            outcome = on_region(region, overlay, index)
            if isinstance(outcome, RegionOk):
                return outcome.response
            unreachable = outcome.unreachable
        return unreachable_result(unreachable)

    def solve(
        self,
        friends: list[dict],
        objective: str = "min_sum",
        categories: list[str] | None = None,
        client_ip: str | None = None,
    ) -> dict:
        """Snap ``friends`` and either rank real shops or pick one intersection.

        ``categories`` (shop category ids) ranks drivable shops of those kinds.
        Without them, the result is still the fairest intersection. Returns a dict
        with ``status`` "ok", "snap_failed", "unreachable" or "no_shop".
        """
        categories = list(categories or [])
        if categories:
            missing = self._shop_cache_message()
            if missing is not None:
                return {"status": "no_shop", "message": missing}
        obj_key: str | list = [objective, categories] if categories else objective
        key = self._request_key(friends, obj_key)
        run = self._lookup(key)
        if run is not None:
            return run.rename(friends)

        points = [(float(f["lng"]), float(f["lat"])) for f in friends]
        modes = {f["friend_id"]: str(f.get("mode") or "car") for f in friends}
        names = {f["friend_id"]: f["name"] for f in friends}

        def on_region(
            region: Region, overlay: SnapOverlay, index: _RunIndex
        ) -> RegionOutcome:
            sources = {f["friend_id"]: overlay.results[f["friend_id"]].node_id for f in friends}
            try:
                meeting = meeting_from_results(
                    sources,
                    index.search(sources, modes=modes),
                    objective,
                    allowed_mask=index.meeting_ok_mask,
                    metric="duration_s",
                    distance_fn=lambda _fid, eids, idx=index: idx.path_length_m(eids),
                )
            except UnreachableFriendsError as exc:
                return RegionRetry(exc.friend_ids)
            if categories:
                shops = self._fair_shops(
                    region,
                    overlay,
                    index,
                    meeting,
                    friends,
                    categories,
                    objective,
                    client_ip=client_ip,
                )
                if not shops:
                    return RegionOk({"status": "no_shop", "message": NO_SHOP_MESSAGE})
                return RegionOk(
                    self._store_run(key, friends, region, overlay, index, meeting, shops=shops)
                )
            return RegionOk(self._store_run(key, friends, region, overlay, index, meeting))

        return self._solve_in_regions(
            friends,
            points,
            on_region=on_region,
            unreachable_result=lambda ids: {
                "status": "unreachable",
                "friend_ids": ids,
                "message": _quote_names([names[f] for f in ids]) + "所在位置無法到達其他人",
            },
            modes=modes,
        )

    def solve_fixed(
        self,
        friends: list[dict],
        destination: dict,
    ) -> dict:
        """Route each of ``friends`` to the fixed ``destination`` (lat, lng): no 集合點 search.

        One Dijkstra per friend, stopping once the destination settles. The result has the
        ``solve`` shape with objective "fixed"; ``status`` is "ok", "snap_failed" (the
        destination's id is ``DESTINATION_ID``) or "unreachable".
        """
        dest = (float(destination["lng"]), float(destination["lat"]))
        key = self._request_key(friends, ["fixed", round(dest[0], 6), round(dest[1], 6)])
        run = self._lookup(key)
        if run is not None:
            return run.rename(friends)

        ends = [*friends, {"friend_id": DESTINATION_ID, "name": DESTINATION_NAME}]
        points = [(float(f["lng"]), float(f["lat"])) for f in friends] + [dest]
        modes = {f["friend_id"]: str(f.get("mode") or "car") for f in friends}
        names = {f["friend_id"]: f["name"] for f in friends}

        def on_region(
            region: Region, overlay: SnapOverlay, index: _RunIndex
        ) -> RegionOutcome:
            dst_node = overlay.results[DESTINATION_ID].node_id
            results = index.search(
                {fid: overlay.results[fid].node_id for fid in names},
                target=dst_node,
                modes=modes,
            )
            unreachable = [fid for fid, res in results.items() if not res.reaches(dst_node)]
            if unreachable:
                return RegionRetry(unreachable)
            per_friend = {}
            for fid, res in results.items():
                path_nodes, edge_ids, duration_s = res.path(dst_node)
                dist_m = index.path_length_m(edge_ids)
                per_friend[fid] = FriendRoute(
                    overlay.results[fid].node_id,
                    dist_m,
                    path_nodes,
                    edge_ids,
                    duration_s=duration_s,
                )
            dists = [r.distance_m for r in per_friend.values()]
            durs = [r.duration_s for r in per_friend.values() if r.duration_s is not None]
            meeting = MeetingResult(
                objective="fixed",
                meeting_node=dst_node,
                total_distance_m=sum(dists),
                max_distance_m=max(dists),
                total_duration_s=sum(durs),
                max_duration_s=max(durs),
                per_friend=per_friend,
                candidate_count=1,
                results=results,
                tie_note="",
                metric="duration_s",
            )
            snap = overlay.results[DESTINATION_ID]
            return RegionOk(
                self._store_run(
                    key,
                    friends,
                    region,
                    overlay,
                    index,
                    meeting,
                    (snap.snapped_lon, snap.snapped_lat),
                )
            )

        return self._solve_in_regions(
            ends,
            points,
            on_region=on_region,
            unreachable_result=lambda ids: {
                "status": "unreachable",
                "friend_ids": ids,
                "message": _quote_names([names[f] for f in ids]) + "所在位置無法到達目的地",
            },
            modes=modes,
            anchor=DESTINATION_ID,
        )

    def _lookup(self, run_id: str) -> _Run | None:
        """The run, marked most recently used; None when unknown or evicted."""
        with self._lock:
            run = self._runs.get(run_id)
            if run is not None:
                self._runs.move_to_end(run_id)
            return run

    def _other_islands(self, overlay: SnapOverlay, ids: list[str],
                       anchor: str | None = None) -> list[str]:
        """Ids snapped onto a different road-network island than the largest group's.

        Ties go to the island of the first id; empty when all share one island. With
        ``anchor`` (one of ``ids``), the island is the anchor's instead of the largest. A
        virtual snap node takes the island of its split edge's from-node.
        """
        g = self.graph
        nodes = []
        for fid in ids:
            snap = overlay.results[fid]
            nodes.append(snap.node_id if snap.node_id >= 0 else int(g.edge_from[snap.edge_id]))
        comp = g.component_of(np.array(nodes, dtype=np.int64)).tolist()
        if anchor is None:
            main = max(dict.fromkeys(comp), key=comp.count)
        else:
            main = comp[ids.index(anchor)]
        return [fid for fid, c in zip(ids, comp) if c != main]

    def _regions(self, points: list[tuple[float, float]]):
        """Region makers to try in turn: base buffer, larger buffer, the whole graph.

        Each region's bbox also covers both ends of every point's nearest edge (within
        ``MAX_SNAP_M``), so a point near the middle of a long road keeps that road.
        """
        g = self.graph
        points = list(points)
        for lon, lat in list(points):
            points.extend(g.nearest_edge_endpoints(lon, lat, MAX_SNAP_M))
        return [
            lambda: g.region_for_points(points, BASE_BUFFER_M),
            lambda: g.region_for_points(points, BASE_BUFFER_M * RETRY_FACTOR),
            lambda: g.region(
                min(g.lon.min(), *(p[0] for p in points)),
                min(g.lat.min(), *(p[1] for p in points)),
                max(g.lon.max(), *(p[0] for p in points)),
                max(g.lat.max(), *(p[1] for p in points)),
                buffer_m=0,
            ),
        ]

    # --- route ------------------------------------------------------------------

    def route(self, source: dict, target: dict) -> dict:
        """Snap ``source`` / ``target`` (lat, lng) and run Dijkstra until the target settles.

        Returns a dict with ``status`` "ok", "snap_failed" or "unreachable".
        """
        points = [(float(source["lng"]), float(source["lat"])),
                  (float(target["lng"]), float(target["lat"]))]
        key = self._route_key(points)
        run = self._lookup(key)
        if run is not None:
            return _copy_result(run.result)

        ends = [{"friend_id": fid, "name": name} for fid, name in ROUTE_NAMES.items()]

        def on_region(
            region: Region, overlay: SnapOverlay, index: _RunIndex
        ) -> RegionOutcome:
            src_node = overlay.results["source"].node_id
            dst_node = overlay.results["target"].node_id
            res = index.search({"source": src_node}, target=dst_node)["source"]
            if not res.reaches(dst_node):
                return RegionRetry(["target"])
            return RegionOk(self._store_route(key, region, overlay, index, res))

        return self._solve_in_regions(
            ends,
            points,
            on_region=on_region,
            unreachable_result=lambda _ids: {
                "status": "unreachable",
                "friend_ids": ["target"],
                "message": "從起點無法到達終點",
            },
        )

    def _route_key(self, points: list[tuple[float, float]]) -> str:
        parts = [(round(lon, 6), round(lat, 6)) for lon, lat in points]
        raw = json.dumps(["route", parts, self.data_version])
        return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:16]

    def _store_route(self, key, region, overlay, index: _RunIndex, res: SearchResult) -> dict:
        def end(fid: str) -> dict:
            snap = overlay.results[fid]
            return {"snapped_lon": snap.snapped_lon, "snapped_lat": snap.snapped_lat,
                    "snap_distance_m": snap.snap_distance_m}

        src, dst = end("source"), end("target")
        _, edge_ids, _duration_s = res.path(overlay.results["target"].node_id)
        distance = index.path_length_m(edge_ids)
        result = {
            "status": "ok",
            "run_id": key,
            "kind": "route",
            "region_bbox": [float(v) for v in region.bbox],
            "source": src,
            "target": dst,
            "distance_m": distance,
            "path": self._path_coords(overlay, edge_ids, (dst["snapped_lon"], dst["snapped_lat"])),
            "visited_nodes": res.visited_nodes,
            "explored_edges": res.explored_edges,
            "execution_time_ms": res.execution_time_ms,
            "notes": list(NOTES),
        }
        res.release()
        return self._remember(_Run(key, result, region, overlay, index, {"source": res},
                                   {"source": ROUTE_COLOR}))

    def _remember(self, run: _Run) -> dict:
        """Store ``run`` (evicting the least recently used); returns a copy of its result.

        When another thread stored the same key meanwhile, keep theirs and rename it.
        """
        with self._lock:
            existing = self._runs.get(run.run_id)
            if existing is None:
                self._runs[run.run_id] = run
                while len(self._runs) > MAX_RUNS:
                    self._runs.popitem(last=False)
                _BUNDLE_POOL.submit(self._prebuild, run)
                return _copy_result(run.result)
            self._runs.move_to_end(run.run_id)
        if run.result.get("kind") == "route":
            return _copy_result(existing.result)
        return existing.rename(run.result["friends"])

    def _request_key(self, friends: list[dict], objective: str | list) -> str:
        """Friend ids, rounded positions and modes, objective, data version: not names or colours.

        A fixed-destination solve passes ``["fixed", lon, lat]`` as ``objective``.
        """
        parts = [
            (
                f["friend_id"],
                round(float(f["lng"]), 6),
                round(float(f["lat"]), 6),
                str(f.get("mode") or "car"),
            )
            for f in friends
        ]
        raw = json.dumps([parts, objective, self.data_version], ensure_ascii=False)
        return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:16]

    def _snap_failed(self, failed: list[dict], overlay: SnapOverlay) -> dict:
        out, messages = [], []
        for f in failed:
            r = overlay.results[f["friend_id"]]
            out.append({
                "friend_id": f["friend_id"],
                "name": f["name"],
                "reason": r.reason,
                "snap_distance_m": r.snap_distance_m,
            })
            messages.append(f"{_quote_names([f['name']])}的位置不在路邊，請他重新放一次")
        return {"status": "snap_failed", "friends": out, "message": "；".join(messages)}

    def _shop_cache_message(self) -> str | None:
        columns = set(self.places.columns)
        if "node_id" not in columns or "category_ids" not in columns:
            return SHOP_CACHE_MESSAGE
        return None

    def _fair_shops(self, region, overlay, index: _RunIndex, meeting: MeetingResult,
                    friends: list[dict], categories: list[str], objective: str,
                    client_ip: str | None = None) -> list[dict]:
        """Top shops inside this region, with a road path for every friend."""
        durations = {f["friend_id"]: meeting.results[f["friend_id"]].dist for f in friends}
        center_lon, center_lat = self.graph.node_lonlat(meeting.meeting_node)
        query = ShopQuery(
            region=region,
            graph=self.graph,
            center_lon=center_lon,
            center_lat=center_lat,
            categories=categories,
            client_ip=client_ip,
        )
        ranked: list[dict] = []
        for shop_source in self._shop_sources:
            candidates = shop_source.fetch(query)
            if candidates is None or len(candidates.frame) == 0:
                continue
            ranked = rank_shops(
                candidates.frame,
                None,
                categories,
                objective,
                durations=durations,
                source=candidates.source,
            )
            if ranked:
                break
        shops = []
        for row in ranked:
            where = locate(self.admin_areas, row["lon"], row["lat"])
            shop_legs = self._shop_legs(
                overlay, index, meeting, friends, row["node_id"], (row["lon"], row["lat"])
            )
            leg_dists = [leg["distance_m"] for leg in shop_legs]
            leg_durs = [leg["duration_s"] for leg in shop_legs]
            entry = {
                "place_id": row["place_id"],
                "name": row["name"],
                "category": row["category"],
                "lon": row["lon"],
                "lat": row["lat"],
                "county": where[0] if where else None,
                "district": where[1] if where else None,
                "total_distance_m": sum(leg_dists),
                "max_distance_m": max(leg_dists) if leg_dists else 0.0,
                "total_duration_s": sum(leg_durs),
                "max_duration_s": max(leg_durs) if leg_durs else 0.0,
                "friends": shop_legs,
                "node_id": row["node_id"],
            }
            if row.get("google_place_id"):
                entry["google_place_id"] = row["google_place_id"]
            shops.append(entry)
        return shops

    def _shop_legs(self, overlay: SnapOverlay, index: _RunIndex, meeting: MeetingResult,
                   friends: list[dict], node_id: int, shop: tuple[float, float]) -> list[dict]:
        """Road path to ``node_id``, with a last point on the shop itself."""
        node_lon, node_lat = self.graph.node_lonlat(node_id)
        legs = []
        for friend in friends:
            fid = friend["friend_id"]
            _nodes, edge_ids, _cost = meeting.results[fid].path(node_id)
            coords = self._path_coords(overlay, edge_ids, (node_lon, node_lat))
            end = [shop[0], shop[1]]
            if not coords or coords[-1] != end:
                coords = [*coords, end]
            legs.append({
                "friend_id": fid,
                "name": friend["name"],
                "distance_m": index.path_length_m(edge_ids),
                "duration_s": index.path_duration_s(edge_ids, str(friend.get("mode") or "car")),
                "path": coords,
            })
        return legs

    def _store_run(self, key, friends, region, overlay, index: _RunIndex, meeting: MeetingResult,
                   meeting_lonlat: tuple[float, float] | None = None,
                   shops: list[dict] | None = None) -> dict:
        """Store a solved run. ``meeting_lonlat`` overrides the meeting node's position
        (a fixed destination may be a virtual snap node). ``shops`` makes the top shop
        the result instead of the intersection."""
        top = shops[0] if shops else None
        if top is not None:
            mlon, mlat = top["lon"], top["lat"]
            meeting_node = int(top["node_id"])
            where = (top["county"], top["district"])
            tie_note = SHOP_TIE_NOTE
            nearby: list[dict] = []
            legs = {leg["friend_id"]: leg for leg in top["friends"]}
        else:
            mlon, mlat = meeting_lonlat or self.graph.node_lonlat(meeting.meeting_node)
            meeting_node = meeting.meeting_node
            located = locate(self.admin_areas, mlon, mlat)
            where = (located[0], located[1]) if located else (None, None)
            tie_note = meeting.tie_note
            nearby = nearest_places(self.places, mlon, mlat)
            legs = {}
        friend_out = []
        for f in friends:
            fid = f["friend_id"]
            snap = overlay.results[fid]
            route = meeting.per_friend[fid]
            res = meeting.results[fid]
            leg = legs.get(fid)
            if leg is not None:
                dist_m = float(leg["distance_m"])
                dur_s = float(leg["duration_s"])
            else:
                dist_m = float(route.distance_m)
                dur_s = (
                    float(route.duration_s)
                    if route.duration_s is not None
                    else index.path_duration_s(route.path_edge_ids, str(f.get("mode") or "car"))
                )
            friend_out.append({
                "friend_id": fid,
                "name": f["name"],
                "color": f["color"],
                "mode": str(f.get("mode") or "car"),
                "snapped_lon": snap.snapped_lon,
                "snapped_lat": snap.snapped_lat,
                "snap_distance_m": snap.snap_distance_m,
                "distance_m": dist_m,
                "duration_s": dur_s,
                "path": leg["path"] if leg else self._path_coords(overlay, route.path_edge_ids, (mlon, mlat)),
                "visited_nodes": res.visited_nodes,
                "explored_edges": res.explored_edges,
                "execution_time_ms": res.execution_time_ms,
            })
        total = sum(f["distance_m"] for f in friend_out)
        worst = max((f["distance_m"] for f in friend_out), default=0.0)
        total_dur = sum(f["duration_s"] for f in friend_out)
        worst_dur = max((f["duration_s"] for f in friend_out), default=0.0)
        public_shops = [{k: v for k, v in shop.items() if k != "node_id"} for shop in (shops or [])]
        result = {
            "status": "ok",
            "run_id": key,
            "objective": meeting.objective,
            "region_bbox": [float(v) for v in region.bbox],
            "meeting": {
                "node_id": meeting_node,
                "lon": mlon,
                "lat": mlat,
                "county": where[0],
                "district": where[1],
                "road": road_name_at(self.graph, overlay, meeting_node),
                "name": top["name"] if top is not None else None,
                "google_place_id": top.get("google_place_id") if top is not None else None,
            },
            "total_distance_m": total,
            "max_distance_m": worst,
            "total_duration_s": total_dur,
            "max_duration_s": worst_dur,
            "tie_note": tie_note,
            "friends": friend_out,
            "nearby_places": nearby,
            "shops": public_shops,
            "notes": list(NOTES),
        }
        for res in meeting.results.values():
            res.release()
        return self._remember(_Run(key, result, region, overlay, index, meeting.results,
                                   {f["friend_id"]: f["color"] for f in friends}))

    @staticmethod
    def _path_coords(overlay: SnapOverlay, edge_ids: list[int], end: tuple[float, float]):
        if not edge_ids:
            return [[end[0], end[1]]]
        out: list[list[float]] = []
        for eid in edge_ids:
            coords = shapely.get_coordinates(overlay.edge_geometry(eid)).tolist()
            if out and coords and out[-1] == coords[0]:
                coords = coords[1:]
            out.extend(coords)
        return out

    # --- run accessors ----------------------------------------------------------

    def _run(self, run_id: str) -> _Run:
        run = self._lookup(run_id)
        if run is None:
            raise RunNotFoundError(run_id)
        return run

    def result(self, run_id: str) -> dict:
        run = self._run(run_id)
        with run.lock:
            return _copy_result(run.result)

    def roads(self, run_id: str) -> dict:
        """Built on each call (a debug endpoint); the bundle is what the app caches."""
        run = self._run(run_id)
        return roads_payload(
            self.graph, run.region, run.overlay, run.index, coord_decimals=COORD_DECIMALS
        )

    def roads_bundle(self, run_id: str) -> bytes:
        """``roads`` as a v2 array bundle (``app.runcodec``)."""
        run = self._run(run_id)
        return run.bundle("roads.bin", lambda: self._build_roads_bundle(run))

    def _build_roads_bundle(self, run: _Run) -> bytes:
        return encode_roads_bundle(self.graph, run.region, run.overlay, run.index)

    def gzipped_bundle(self, run_id: str, name: str) -> bytes:
        """``roads.bin`` or ``playback.bin`` gzipped once and cached with the run."""
        return self._gzipped(self._run(run_id), name)

    def _gzipped(self, run: _Run, name: str) -> bytes:
        # The raw bundle is only kept when a client asked for it uncompressed.
        build = self._build_roads_bundle if name == "roads.bin" else self._build_playback_bundle
        return run.gzipped_bundle(name, lambda: build(run))

    def _prebuild(self, run: _Run) -> None:
        """Build both gzipped bundles now: the client asks for them right after solving."""
        for name in ("roads.bin", "playback.bin"):
            try:
                self._gzipped(run, name)
            except Exception:  # noqa: BLE001 - the request path builds (and reports) again
                _log.exception("prebuilding %s for run %s failed", name, run.run_id)

    def playback(self, run_id: str) -> dict:
        """Built on each call (a debug endpoint); the bundle is what the app caches."""
        return playback_payload(self._playback_arrays(self._run(run_id)))

    def playback_bundle(self, run_id: str) -> bytes:
        """``playback`` as an array bundle; friend ``i``'s arrays are named ``"{i}.<field>"``."""
        run = self._run(run_id)
        return run.bundle("playback.bin", lambda: self._build_playback_bundle(run))

    def _build_playback_bundle(self, run: _Run) -> bytes:
        return encode_playback(self._playback_arrays(run))

    def _playback_arrays(self, run: _Run) -> list[dict]:
        # Under the run lock: colours change on rename, and traces are shared state.
        with run.lock:
            return playback_arrays(run.searches, run.friend_colors)

    def events(self, run_id: str, friend_id: str, offset: int = 0, limit: int = 1000) -> dict:
        trace = self._run(run_id).trace(friend_id)
        return {"total": len(trace), "events": trace.events(offset, limit)}


def load_service(cache_dir: str | Path) -> PlaygroundService | None:
    """The service, or None when the cache is missing."""
    try:
        return PlaygroundService(cache_dir)
    except CacheMissingError:
        return None

