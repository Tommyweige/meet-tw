"""Contract tests for ShopSource adapters, fallback to OSM, and run bundle caching."""

from __future__ import annotations

import gzip
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace

import geopandas as gpd
import numpy as np
import pytest
from app.places.google_text_search import LiveGooglePlace
from app.places.rank import rank_shops
from app.places.shop_source import (
    GoogleShopSource,
    OsmShopSource,
    ShopCandidates,
    ShopQuery,
    ShopSource,
)
from app.run_bundles import encode_roads_bundle
from app.service import PlaygroundService, RegionOk, RegionRetry
from shapely.geometry import Point


def _osm_places() -> gpd.GeoDataFrame:
    rows = [
        {
            "place_id": "node/1",
            "name": "北車火鍋",
            "category": "火鍋",
            "category_ids": "hotpot,restaurant",
            "lon": 121.517,
            "lat": 25.047,
            "node_id": 10,
            "geometry": Point(121.517, 25.047),
        },
        {
            "place_id": "node/2",
            "name": "高雄咖啡",
            "category": "咖啡廳",
            "category_ids": "cafe",
            "lon": 120.302,
            "lat": 22.631,
            "node_id": 20,
            "geometry": Point(120.302, 22.631),
        },
    ]
    return gpd.GeoDataFrame(rows, crs="EPSG:4326")


def _fake_graph_and_region():
    node_id = np.array([10, 11, 20], dtype=np.int64)
    lon = np.array([121.5172, 121.5190, 120.3020], dtype=np.float64)
    lat = np.array([25.0472, 25.0480, 22.6310], dtype=np.float64)
    graph = SimpleNamespace(node_id=node_id, lon=lon, lat=lat)
    region = SimpleNamespace(
        bbox=(121.50, 25.03, 121.55, 25.06),
        node_mask=np.array([True, True, False], dtype=bool),
    )
    return graph, region


@dataclass
class _StubGoogleSearch:
    hits: list[LiveGooglePlace] | None
    calls: list[tuple[list[str], float, float, float, str | None]]

    def __init__(self, hits: list[LiveGooglePlace] | None) -> None:
        self.hits = hits
        self.calls = []

    def search(
        self,
        categories: list[str],
        center_lon: float,
        center_lat: float,
        *,
        radius_m: float = 3000.0,
        client_ip: str | None = None,
    ) -> list[LiveGooglePlace] | None:
        self.calls.append((list(categories), center_lon, center_lat, radius_m, client_ip))
        return self.hits


def test_osm_shop_source_clips_to_region_bbox() -> None:
    graph, region = _fake_graph_and_region()
    source: ShopSource = OsmShopSource(_osm_places())
    query = ShopQuery(
        region=region,
        graph=graph,
        center_lon=121.517,
        center_lat=25.047,
        categories=["hotpot", "cafe"],
    )

    candidates = source.fetch(query)
    assert isinstance(candidates, ShopCandidates)
    assert candidates.source == "osm"
    assert candidates.frame["place_id"].tolist() == ["node/1"]

    empty_region = SimpleNamespace(
        bbox=(122.0, 24.0, 122.1, 24.1),
        node_mask=np.array([False, False, False], dtype=bool),
    )
    empty = source.fetch(
        ShopQuery(
            region=empty_region,
            graph=graph,
            center_lon=122.05,
            center_lat=24.05,
            categories=["hotpot"],
        )
    )
    assert empty is not None
    assert len(empty.frame) == 0


def test_google_shop_source_snaps_hits_and_feeds_rank_shops() -> None:
    graph, region = _fake_graph_and_region()
    stub = _StubGoogleSearch(
        [
            LiveGooglePlace(
                place_id="google/g1",
                google_place_id="g1",
                name="石二鍋 站前店",
                category="火鍋",
                category_id="hotpot",
                lon=121.5171,
                lat=25.0471,
            )
        ]
    )
    source: ShopSource = GoogleShopSource(stub)
    query = ShopQuery(
        region=region,
        graph=graph,
        center_lon=121.517,
        center_lat=25.047,
        categories=["hotpot"],
        client_ip="1.2.3.4",
    )

    candidates = source.fetch(query)
    assert candidates is not None
    assert candidates.source == "google"
    assert candidates.frame["node_id"].tolist() == [10]
    assert stub.calls == [(["hotpot"], 121.517, 25.047, 3000.0, "1.2.3.4")]

    ranked = rank_shops(
        candidates.frame,
        None,
        ["hotpot"],
        "min_sum",
        durations={"a": {10: 120.0}, "b": {10: 180.0}},
        source=candidates.source,
    )
    assert len(ranked) == 1
    assert ranked[0]["google_place_id"] == "g1"
    assert ranked[0]["total_duration_s"] == pytest.approx(300.0)


def test_google_shop_source_returns_none_when_no_hits_or_no_nodes_in_region() -> None:
    graph, region = _fake_graph_and_region()

    none_stub = _StubGoogleSearch(None)
    assert (
        GoogleShopSource(none_stub).fetch(
            ShopQuery(region, graph, 121.517, 25.047, ["hotpot"])
        )
        is None
    )

    far_stub = _StubGoogleSearch(
        [
            LiveGooglePlace(
                place_id="google/far",
                google_place_id="far",
                name="遠方火鍋",
                category="火鍋",
                category_id="hotpot",
                lon=120.302,
                lat=22.631,
            )
        ]
    )
    assert (
        GoogleShopSource(far_stub).fetch(
            ShopQuery(region, graph, 121.517, 25.047, ["hotpot"])
        )
        is None
    )


def test_region_outcome_types_are_distinct() -> None:
    ok = RegionOk({"status": "ok"})
    retry = RegionRetry(["f1"])
    assert ok.response == {"status": "ok"}
    assert retry.unreachable == ["f1"]


def test_run_gzipped_bundle_reuses_raw_cache_and_builds_once() -> None:
    from app.service import _Run

    run = _Run(
        run_id="r1",
        result={},
        region=None,  # type: ignore[arg-type]
        overlay=None,  # type: ignore[arg-type]
        index=None,  # type: ignore[arg-type]
        searches={},
        friend_colors={},
    )
    calls = 0

    def build() -> bytes:
        nonlocal calls
        calls += 1
        return b"payload-bytes"

    first = run.gzipped_bundle("roads.bin", build)
    second = run.gzipped_bundle("roads.bin", build)
    assert first == second
    assert gzip.decompress(first) == b"payload-bytes"
    assert calls == 1

    # When the raw bundle is already cached, gzipped_bundle compresses it without rebuilding.
    run_with_raw = _Run(
        run_id="r2",
        result={},
        region=None,  # type: ignore[arg-type]
        overlay=None,  # type: ignore[arg-type]
        index=None,  # type: ignore[arg-type]
        searches={},
        friend_colors={},
    )
    run_with_raw.bundle("playback.bin", lambda: b"raw-playback")
    raw_calls = 0

    def should_not_run() -> bytes:
        nonlocal raw_calls
        raw_calls += 1
        return b"rebuilt"

    gz = run_with_raw.gzipped_bundle("playback.bin", should_not_run)
    assert gzip.decompress(gz) == b"raw-playback"
    assert raw_calls == 0


def test_service_solve_falls_back_from_google_to_osm(tmp_path: Path) -> None:
    from tests.test_api import THREE, _request, _write_cache

    cache = tmp_path / "cache"
    _write_cache(cache)

    # First verify live Google hits are ranked when present.
    live_hit = LiveGooglePlace(
        place_id="google/live1",
        google_place_id="live1",
        name="即時咖啡",
        category="咖啡廳",
        category_id="cafe",
        lon=121.005,
        lat=25.005,
    )
    svc_live = PlaygroundService(cache, google_search=_StubGoogleSearch([live_hit]))  # type: ignore[arg-type]
    req = _request(THREE)
    req["categories"] = ["cafe"]
    live_body = svc_live.solve(req["friends"], req["objective"], req["categories"], client_ip="9.9.9.9")
    assert live_body["status"] == "ok"
    assert live_body["shops"][0]["google_place_id"] == "live1"
    assert live_body["shops"][0]["name"] == "即時咖啡"

    # When Google returns an unrankable hit (outside snap radius), fallback hits OSM.
    bad_hit = LiveGooglePlace(
        place_id="google/bad",
        google_place_id="bad",
        name="離譜咖啡",
        category="咖啡廳",
        category_id="cafe",
        lon=122.0,
        lat=24.0,
    )
    svc_fallback = PlaygroundService(cache, google_search=_StubGoogleSearch([bad_hit]))  # type: ignore[arg-type]
    fb_body = svc_fallback.solve(req["friends"], req["objective"], req["categories"])
    assert fb_body["status"] == "ok"
    assert fb_body["shops"][0]["name"] == "咖啡甲"
    assert "google_place_id" not in fb_body["shops"][0]


def test_roads_bundle_reuses_run_index_edge_arrays(tmp_path: Path) -> None:
    from app.runcodec import decode_roads

    from tests.test_api import THREE, _request, _write_cache

    cache = tmp_path / "cache"
    _write_cache(cache)
    svc = PlaygroundService(cache)
    body = svc.solve(_request(THREE)["friends"], "min_sum")
    run = svc._run(body["run_id"])
    raw = encode_roads_bundle(svc.graph, run.region, run.overlay, run.index)
    decoded = decode_roads(raw)
    assert np.array_equal(decoded["edgeFrom"], run.index.edge_from_index)
    assert np.array_equal(decoded["edgeTo"], run.index.edge_to_index)


def test_setting_google_search_after_init_updates_shop_sources(tmp_path: Path) -> None:
    from tests.test_api import _write_cache

    cache = tmp_path / "cache"
    _write_cache(cache)
    svc = PlaygroundService(cache)
    assert [type(s) for s in svc._shop_sources] == [OsmShopSource]

    fake = _StubGoogleSearch([])
    svc.google_search = fake  # type: ignore[assignment]
    assert [type(s) for s in svc._shop_sources] == [GoogleShopSource, OsmShopSource]

    svc.google_search = None
    assert [type(s) for s in svc._shop_sources] == [OsmShopSource]


def test_lifespan_wires_google_and_osm_shop_sources_and_tears_down(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.main import app
    from fastapi.testclient import TestClient

    from tests.test_api import _write_cache

    cache = tmp_path / "cache"
    _write_cache(cache)
    monkeypatch.setenv("TRN_CACHE_DIR", str(cache))
    monkeypatch.setenv("TRN_GOOGLE_PLACE_CACHE", str(cache / "google_place_ids.sqlite"))
    monkeypatch.setenv("TRN_METRICS_DB", str(cache / "metrics.sqlite"))

    with TestClient(app) as client:
        assert client.get("/api/health").json() == {"ok": True}
        assert app.state.service is not None
        assert app.state.google_search is not None
        assert app.state.google_places is not None
        assert app.state.metrics is not None
        assert app.state.service.google_search is app.state.google_search
        assert [type(s) for s in app.state.service._shop_sources] == [
            GoogleShopSource,
            OsmShopSource,
        ]
        google_source = app.state.service._shop_sources[0]
        assert isinstance(google_source, GoogleShopSource)
        assert google_source._search_client is app.state.google_search

    assert app.state.service is None
    assert app.state.google_search is None
    assert app.state.google_places is None
    assert app.state.metrics is None
