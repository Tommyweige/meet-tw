"""Preprocess the Taiwan OSM extract into the cached 路口-level road graph.

Usage:
    PYTHONUTF8=1 python -u scripts/preprocess_osm.py [--pbf PATH] [--out DIR]

Writes DIR/nodes.parquet, DIR/edges.parquet (GeoParquet), DIR/meta.json and
DIR/preprocess.log. See docs/spec.md 4.2 and docs/adr/0001.
"""

from __future__ import annotations

import argparse
import json
import logging
import sys
import threading
import time
from datetime import UTC, datetime
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "backend"))

from app.graph.build import build_graph, prune_to_strong_cores
from tqdm import tqdm

DEFAULT_PBF = REPO_ROOT / "backend" / "data" / "taiwan-latest.osm.pbf"
DEFAULT_OUT = REPO_ROOT / "backend" / "data" / "cache"
COASTLINE_PATH = REPO_ROOT / "frontend" / "src" / "map" / "taiwanMainIsland.json"

log = logging.getLogger("preprocess_osm")


def _timed_step(bar: tqdm, label: str, fn, *args, **kwargs):
    """Run one long step, ticking an elapsed-seconds postfix so the bar stays alive."""
    bar.set_description(label)
    stop = threading.Event()
    start = time.perf_counter()

    def tick():
        while not stop.wait(1.0):
            bar.set_postfix_str(f"{label}: {time.perf_counter() - start:.0f}s", refresh=True)

    t = threading.Thread(target=tick, daemon=True)
    t.start()
    try:
        result = fn(*args, **kwargs)
    finally:
        stop.set()
        t.join()
    elapsed = time.perf_counter() - start
    log.info("%s done in %.1fs", label, elapsed)
    bar.set_postfix_str(f"{label}: {elapsed:.1f}s", refresh=True)
    bar.update(1)
    return result


def _read_network(pbf: Path):
    import pyrosm

    return pyrosm.OSM(str(pbf)).get_network(
        network_type="driving+service",
        extra_attributes=["motorcycle", "moped", "motor_vehicle", "motorcar", "motorroad", "ref"],
        nodes=True,
    )


POI_FILTER = {
    "amenity": ["restaurant", "cafe", "fast_food"],
    "shop": ["convenience", "coffee"],
    "leisure": ["park"],
    "tourism": ["attraction", "viewpoint", "museum"],
}


def _build_admin(pbf: Path, path: Path):
    import pyrosm
    from app.places.build import build_admin_areas, save_admin_areas

    boundaries = pyrosm.OSM(str(pbf)).get_boundaries(boundary_type="administrative")
    admin = build_admin_areas(boundaries)
    save_admin_areas(admin, path)
    return admin


def _build_places(pbf: Path, path: Path, nodes):
    """Named places, each snapped to the nearest driving intersection.

    ``extra_attributes`` keeps ``cuisine`` as a column without requiring that tag,
    so a restaurant is still read when it has no cuisine. Snapping uses node
    coordinates only: road geometries stay out of this step.
    """
    import pyrosm
    from app.places.build import build_places, save_places, snap_places_to_nodes

    pois = pyrosm.OSM(str(pbf)).get_pois(custom_filter=POI_FILTER, extra_attributes=["cuisine"])
    places = build_places(pois)
    del pois
    places = snap_places_to_nodes(
        places,
        nodes["node_id"].to_numpy(),
        nodes["lon"].to_numpy(),
        nodes["lat"].to_numpy(),
    )
    save_places(places, path)
    snapped = int((places["node_id"].to_numpy() >= 0).sum())
    log.info("places snapped to a road node: %d of %d", snapped, len(places))
    return places


def _peak_memory_mb() -> float | None:
    """Peak working set of this process in MB (Windows only; None elsewhere)."""
    if sys.platform != "win32":
        return None
    import ctypes
    from ctypes import wintypes

    class Counters(ctypes.Structure):
        _fields_ = [
            ("cb", wintypes.DWORD),
            ("PageFaultCount", wintypes.DWORD),
            ("PeakWorkingSetSize", ctypes.c_size_t),
            ("WorkingSetSize", ctypes.c_size_t),
            ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
            ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
            ("PagefileUsage", ctypes.c_size_t),
            ("PeakPagefileUsage", ctypes.c_size_t),
        ]

    counters = Counters()
    counters.cb = ctypes.sizeof(Counters)
    psapi = ctypes.WinDLL("psapi")
    kernel32 = ctypes.WinDLL("kernel32")
    kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    psapi.GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD]
    psapi.GetProcessMemoryInfo.restype = wintypes.BOOL
    try:
        handle = kernel32.GetCurrentProcess()
        if not psapi.GetProcessMemoryInfo(handle, ctypes.byref(counters), counters.cb):
            return None
    except (OSError, ctypes.ArgumentError):
        return None
    return counters.PeakWorkingSetSize / 2**20


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--pbf", type=Path, default=DEFAULT_PBF)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    args = parser.parse_args(argv)

    pbf: Path = args.pbf.resolve()
    out: Path = args.out.resolve()
    if not COASTLINE_PATH.is_file():
        print(
            f"Coastline file not found: {COASTLINE_PATH} "
            "(expected frontend/src/map/taiwanMainIsland.json; staging directories must include it)",
            file=sys.stderr,
        )
        return 1
    if not pbf.exists():
        print(f"PBF not found: {pbf}", file=sys.stderr)
        return 1
    out.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(
        filename=out / "preprocess.log",
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        encoding="utf-8",
    )
    log.info("start pbf=%s out=%s", pbf, out)
    t0 = time.perf_counter()

    steps = ["read PBF", "build graph", "prune traps", "write nodes", "write edges",
             "admin areas", "places"]
    with tqdm(total=len(steps), unit="step", dynamic_ncols=True) as bar:
        result = _timed_step(bar, steps[0], _read_network, pbf)
        raw_edges = result[1] if isinstance(result, tuple) else result
        log.info("input edge rows: %d", len(raw_edges))
        nodes, edges = _timed_step(bar, steps[1], build_graph, raw_edges)
        del raw_edges, result
        log.info("graph before pruning: %d nodes, %d edges", len(nodes), len(edges))
        before = (len(nodes), len(edges))
        nodes, edges = _timed_step(bar, steps[2], prune_to_strong_cores, nodes, edges)
        log.info("graph after pruning: %d nodes, %d edges (pruned %d nodes, %d edges)",
                 len(nodes), len(edges), before[0] - len(nodes), before[1] - len(edges))
        print(f"Pruned {before[0] - len(nodes)} of {before[0]} nodes, "
              f"{before[1] - len(edges)} of {before[1]} edges")
        _timed_step(bar, steps[3], nodes.to_parquet, out / "nodes.parquet", index=False)
        _timed_step(bar, steps[4], edges.to_parquet, out / "edges.parquet", index=False)
        admin = _timed_step(bar, steps[5], _build_admin, pbf, out / "admin_areas.parquet")
        places = _timed_step(bar, steps[6], _build_places, pbf, out / "places.parquet", nodes)
        log.info("admin areas: %d, places: %d", len(admin), len(places))

    stat = pbf.stat()
    meta = {
        "schema_version": 2,
        "pbf_name": pbf.name,
        "pbf_size": stat.st_size,
        "pbf_mtime_iso": datetime.fromtimestamp(stat.st_mtime, UTC).isoformat(),
        "built_at_iso": datetime.now(UTC).isoformat(),
        "node_count": len(nodes),
        "edge_count": len(edges),
        "scooter_edge_count": int(edges["scooter_ok"].sum()) if "scooter_ok" in edges.columns else len(edges),
        "admin_area_count": len(admin),
        "place_count": len(places),
    }
    (out / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    elapsed = time.perf_counter() - t0
    log.info("meta: %s", meta)
    peak = _peak_memory_mb()
    log.info("finished in %.1fs, peak working set %s MB", elapsed,
             f"{peak:.0f}" if peak is not None else "n/a")
    print(f"Done in {elapsed:.1f}s: {meta['node_count']} nodes, {meta['edge_count']} edges -> {out}")
    if peak is not None:
        print(f"Peak memory: {peak:.0f} MB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
