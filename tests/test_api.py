"""HTTP API: graph status, meeting solve, route, place suggestions, run result / roads / playback / events."""

import itertools
import json
import os
from pathlib import Path

import geopandas as gpd
import numpy as np
import pytest
from app.algorithms.dijkstra import Dijkstra
from app.bundle import decode_bundle
from app.geocode import GeocodeUnavailable
from app.graph.build import build_graph
from app.graph.snap import road_name_at, snap_friends
from app.graph.store import RoadGraph
from app.main import app, get_geocoder
from app.optimization.meeting_point import TIE_NOTE, solve_meeting
from app.places.build import save_admin_areas, save_places, snap_places_to_nodes
from app.runcodec import decode_playback, decode_roads
from app.service import PlaygroundService, has_exact_local_match
from fastapi.testclient import TestClient
from shapely.geometry import LineString, Point, box

DATA_VERSION = "2026-01-01T00:00:00+00:00"

# A 3x3 grid of two-way roads, about 500 m apart, plus a separate road (an "island")
# about 2 km east that no road connects to the grid.
GRID = {
    (i, j): (121.000 + 0.005 * i, 25.000 + 0.005 * j) for i in range(3) for j in range(3)
}
ISLAND = [(121.030, 25.000), (121.032, 25.000)]


def _rows():
    rows = []
    way = 1
    node_id = {key: n for n, key in enumerate(sorted(GRID), start=1)}
    for (i, j), p in sorted(GRID.items()):
        for di, dj in ((1, 0), (0, 1)):
            q_key = (i + di, j + dj)
            if q_key not in GRID:
                continue
            rows.append(
                {
                    "u": node_id[(i, j)],
                    "v": node_id[q_key],
                    "id": way,
                    "highway": "residential",
                    "name": f"road {way}",
                    "geometry": LineString([p, GRID[q_key]]),
                }
            )
            way += 1
    rows.append(
        {
            "u": 100,
            "v": 101,
            "id": way,
            "highway": "residential",
            "name": "island road",
            "geometry": LineString(ISLAND),
        }
    )
    # Two short roads joined only through an intersection about 9 km north (outside the
    # 5 km buffer), and outside every admin area.
    for k, (u, v) in enumerate(DETOUR, start=1):
        rows.append(
            {
                "u": 200 + DETOUR_NODES.index(u),
                "v": 200 + DETOUR_NODES.index(v),
                "id": 500 + k,
                "highway": "residential",
                "name": f"detour {k}",
                "geometry": LineString([u, v]),
            }
        )
    return rows


DETOUR_NODES = [
    (121.200, 25.0), (121.201, 25.0), (121.202, 25.08), (121.203, 25.0), (121.204, 25.0),
    (121.202, 25.09), (121.201, 24.999), (121.203, 24.999),
]
# The stubs (last three) make the joints real intersections, so nothing is merged away.
DETOUR = [
    (DETOUR_NODES[0], DETOUR_NODES[1]),
    (DETOUR_NODES[1], DETOUR_NODES[2]),
    (DETOUR_NODES[2], DETOUR_NODES[3]),
    (DETOUR_NODES[3], DETOUR_NODES[4]),
    (DETOUR_NODES[2], DETOUR_NODES[5]),
    (DETOUR_NODES[1], DETOUR_NODES[6]),
    (DETOUR_NODES[3], DETOUR_NODES[7]),
]


def _write_cache(path, extra_rows=()):
    rows = _rows() + list(extra_rows)
    nodes, edges = build_graph(gpd.GeoDataFrame(rows, geometry="geometry", crs="EPSG:4326"))
    path.mkdir(parents=True, exist_ok=True)
    nodes.to_parquet(path / "nodes.parquet", index=False)
    edges.to_parquet(path / "edges.parquet", index=False)
    admin = gpd.GeoDataFrame(
        {"county": ["臺北市"], "district": ["信義區"]},
        geometry=[box(120.99, 24.99, 121.02, 25.02)],
        crs="EPSG:4326",
    )
    save_admin_areas(admin, path / "admin_areas.parquet")
    pts = [
        ("node/1", "咖啡甲", "咖啡店", 121.0052, 25.0051),
        ("node/2", "便利乙", "便利商店", 121.0060, 25.0040),
        ("node/3", "公園丙", "公園", 121.0035, 25.0055),
        ("node/4", "遠方餐廳", "餐廳", 121.0150, 25.0150),
        ("node/5", "象山", "景點", 121.018, 24.995),
        ("node/6", "北海岸", "景點", 121.54, 25.28),
    ]
    places = gpd.GeoDataFrame(
        {
            "place_id": [p[0] for p in pts],
            "name": [p[1] for p in pts],
            "category": [p[2] for p in pts],
            "category_ids": ["cafe", "convenience", "", "restaurant", "", ""],
            "lon": [p[3] for p in pts],
            "lat": [p[4] for p in pts],
        },
        geometry=[Point(p[3], p[4]) for p in pts],
        crs="EPSG:4326",
    )
    places = snap_places_to_nodes(
        places, nodes["node_id"].to_numpy(), nodes["lon"].to_numpy(), nodes["lat"].to_numpy()
    )
    save_places(places, path / "places.parquet")
    meta = {
        "pbf_mtime_iso": DATA_VERSION,
        "node_count": len(nodes),
        "edge_count": len(edges),
    }
    (path / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    return nodes, edges


@pytest.fixture
def cache(tmp_path):
    path = tmp_path / "cache"
    nodes, edges = _write_cache(path)
    return path, nodes, edges


@pytest.fixture(autouse=True)
def _reset_limiters():
    app.state.solve_limiter.reset()
    app.state.geocode_limiter.reset()
    app.state.suggest_limiter.reset()
    app.state.dijkstra_limiter.reset()
    app.state.snap_limiter.reset()
    app.state.google_id_limiter.reset()
    app.state.runs_limiter.reset()


@pytest.fixture
def client(cache, monkeypatch):
    monkeypatch.setenv("TRN_CACHE_DIR", str(cache[0]))
    with TestClient(app) as c:
        yield c


def test_health(client):
    assert client.get("/api/health").json() == {"ok": True}


def test_status_reports_loaded_graph_counts(client, cache):
    _, nodes, edges = cache
    body = client.get("/api/graph/status").json()
    assert body == {
        "loaded": True,
        "data_source": "OpenStreetMap 台灣",
        "data_version": DATA_VERSION,
        "node_count": len(nodes),
        "edge_count": len(edges),
        "scooter_mask_available": True,
    }


def test_missing_cache_still_starts_and_graph_endpoints_return_503(tmp_path, monkeypatch):
    monkeypatch.setenv("TRN_CACHE_DIR", str(tmp_path / "nothing"))
    with TestClient(app) as c:
        status = c.get("/api/graph/status").json()
        assert status["loaded"] is False
        r = c.post("/api/meeting/solve", json=_request(THREE))
        assert r.status_code == 503
        assert "python -u scripts/preprocess_osm.py" in r.json()["detail"]
        assert c.get("/api/runs/abc/result").status_code == 503


def _friend(fid, name, lon, lat, color="#4285F4"):
    return {"friend_id": fid, "name": name, "lat": lat, "lng": lon, "color": color}


def _request(friends, objective="min_sum"):
    return {"friends": friends, "objective": objective}


THREE = [
    _friend("f_1", "A", 121.0012, 25.0001, "#4285F4"),
    _friend("f_2", "B", 121.0098, 25.0051, "#DB4437"),
    _friend("f_3", "C", 121.0049, 25.0099, "#0F9D58"),
]


def _expected_meeting(cache_dir, friends, objective="min_sum"):
    graph = RoadGraph.load(cache_dir)
    pts = [(f["lng"], f["lat"]) for f in friends]
    region = graph.region_for_points(pts, 5000)
    overlay = snap_friends(graph, region, [(f["friend_id"], f["lng"], f["lat"]) for f in friends])
    adjacency = overlay.apply(region.adjacency())
    sources = {f["friend_id"]: overlay.results[f["friend_id"]].node_id for f in friends}
    return graph, overlay, solve_meeting(adjacency, sources, objective=objective, trace=False)


@pytest.mark.parametrize("objective", ["min_sum", "minimax"])
def test_solve_three_friends(client, cache, objective):
    body = client.post("/api/meeting/solve", json=_request(THREE, objective)).json()
    graph, overlay, expected = _expected_meeting(cache[0], THREE, objective)

    assert body["status"] == "ok"
    assert body["objective"] == objective
    m = body["meeting"]
    assert m["node_id"] == expected.meeting_node
    assert (m["lon"], m["lat"]) == pytest.approx(graph.node_lonlat(expected.meeting_node))
    assert (m["county"], m["district"]) == ("臺北市", "信義區")
    assert m["road"] == road_name_at(graph, overlay, expected.meeting_node)
    assert isinstance(m["road"], str) and m["road"]
    assert body["total_distance_m"] == pytest.approx(expected.total_distance_m)
    assert body["max_distance_m"] == pytest.approx(expected.max_distance_m)
    assert body["tie_note"] == TIE_NOTE
    assert body["notes"] == ["未考慮轉彎限制", "結果只限分析區域內"]
    lo_lon, lo_lat, hi_lon, hi_lat = body["region_bbox"]
    assert lo_lon < 121.0 and hi_lon > 121.01 and lo_lat < 25.0 and hi_lat > 25.01

    places = body["nearby_places"]
    assert places, "the grid centre has places within 500 m"
    dists = [p["distance_m"] for p in places]
    assert dists == sorted(dists) and all(d <= 500 for d in dists)
    assert "遠方餐廳" not in {p["name"] for p in places}

    assert [f["friend_id"] for f in body["friends"]] == ["f_1", "f_2", "f_3"]
    for f, sent in zip(body["friends"], THREE, strict=True):
        assert f["name"] == sent["name"] and f["color"] == sent["color"]
        assert f["distance_m"] == pytest.approx(expected.per_friend[f["friend_id"]].distance_m)
        assert f["snap_distance_m"] < 20
        path = f["path"]
        assert path[0] == pytest.approx([f["snapped_lon"], f["snapped_lat"]], abs=1e-9)
        assert path[-1] == pytest.approx([m["lon"], m["lat"]], abs=1e-9)
        assert all(a != b for a, b in itertools.pairwise(path)), "no duplicate joints"
        assert f["visited_nodes"] > 0 and f["explored_edges"] > 0
        assert f["execution_time_ms"] >= 0

    assert client.get(f"/api/runs/{body['run_id']}/result").json() == body


@pytest.mark.parametrize("objective", ["min_sum", "minimax"])
def test_solve_ranks_real_shops(client, objective):
    req = _request(THREE, objective)
    req["categories"] = ["restaurant", "cafe", "convenience"]
    body = client.post("/api/meeting/solve", json=req).json()

    assert body["status"] == "ok"
    assert body["nearby_places"] == []
    assert body["tie_note"] == "依規則選出的店，可能有其他同樣公平的店"
    shops = body["shops"]
    assert 1 <= len(shops) <= 30
    assert {shop["name"] for shop in shops} <= {"咖啡甲", "便利乙", "遠方餐廳"}
    assert "公園丙" not in {shop["name"] for shop in shops}
    top = shops[0]
    assert body["meeting"]["name"] == top["name"]
    assert (body["meeting"]["lon"], body["meeting"]["lat"]) == (top["lon"], top["lat"])
    assert top["county"] == "臺北市" and top["district"] == "信義區"
    assert [leg["name"] for leg in top["friends"]] == ["A", "B", "C"]
    assert top["total_distance_m"] == pytest.approx(sum(leg["distance_m"] for leg in top["friends"]))
    assert top["max_distance_m"] == pytest.approx(max(leg["distance_m"] for leg in top["friends"]))
    key = "total_distance_m" if objective == "min_sum" else "max_distance_m"
    assert [shop[key] for shop in shops] == sorted(shop[key] for shop in shops)
    for leg, friend in zip(top["friends"], body["friends"], strict=True):
        assert friend["distance_m"] == pytest.approx(leg["distance_m"])
        assert friend["path"][-1] == pytest.approx([top["lon"], top["lat"]])
        assert friend["path"][0] == pytest.approx([friend["snapped_lon"], friend["snapped_lat"]], abs=1e-9)


def test_solve_rejects_an_unknown_shop_category(client):
    req = _request(THREE)
    req["categories"] = ["hotpot", "mall"]
    assert client.post("/api/meeting/solve", json=req).status_code == 422


def test_solve_says_when_no_shop_matches(client):
    req = _request(THREE)
    req["categories"] = ["yakiniku"]
    assert client.post("/api/meeting/solve", json=req).json() == {
        "status": "no_shop",
        "message": "這幾類沒有大家都到得了的店",
    }


def test_solve_asks_to_preprocess_when_shops_are_not_snapped(tmp_path, monkeypatch):
    path = tmp_path / "cache"
    _write_cache(path)
    places = gpd.read_parquet(path / "places.parquet").drop(columns=["node_id"])
    save_places(places, path / "places.parquet")
    monkeypatch.setenv("TRN_CACHE_DIR", str(path))
    req = _request(THREE)
    req["categories"] = ["cafe"]
    with TestClient(app) as c:
        assert c.post("/api/meeting/solve", json=req).json()["message"] == "店家還沒對到道路，請重新執行預處理"


def test_solve_rejects_bad_requests(client):
    one = _request(THREE[:1])
    dup = _request([THREE[0], THREE[0]])
    twenty_one = _request([_friend(f"f_{i}", str(i), 121.0, 25.0) for i in range(21)])
    bad_objective = _request(THREE, "fastest")
    for req in (one, dup, twenty_one, bad_objective):
        assert client.post("/api/meeting/solve", json=req).status_code == 422


def test_friend_far_from_roads_is_named_in_snap_failed(client):
    far = _friend("f_far", "阿遠", 121.005, 25.010 + 0.02)  # about 2.2 km north of the grid
    body = client.post("/api/meeting/solve", json=_request([THREE[0], far])).json()

    assert body["status"] == "snap_failed"
    assert [f["friend_id"] for f in body["friends"]] == ["f_far"]
    failed = body["friends"][0]
    assert failed["name"] == "阿遠" and failed["reason"] == "too_far"
    assert 2000 < failed["snap_distance_m"] < 2400
    assert body["message"] == "「阿遠」的位置不在路邊，請他重新放一次"


def test_friend_on_island_is_unreachable(client):
    island = _friend("f_isl", "島民", 121.031, 25.0001)
    body = client.post("/api/meeting/solve", json=_request([*THREE[:2], island])).json()

    assert body == {
        "status": "unreachable",
        "friend_ids": ["f_isl"],
        "message": "「島民」所在位置無法到達其他人",
    }


def test_unreachable_in_5km_region_retries_with_a_larger_region(client):
    friends = [_friend("f_a", "A", 121.2005, 25.0001), _friend("f_b", "B", 121.2035, 25.0001)]
    req = _request(friends)
    body = client.post("/api/meeting/solve", json=req).json()

    assert body["status"] == "ok"
    assert body["region_bbox"][3] > 25.08, "the region grew to include the detour"
    assert (body["meeting"]["county"], body["meeting"]["district"]) == (None, None)
    for f in body["friends"]:
        assert f["distance_m"] > 8000


def test_roads_and_playback_agree_with_the_result(client):
    body = client.post("/api/meeting/solve", json=_request(THREE)).json()
    run = body["run_id"]
    roads = client.get(f"/api/runs/{run}/roads").json()
    playback = client.get(f"/api/runs/{run}/playback").json()

    lon, lat = roads["nodes"]["lon"], roads["nodes"]["lat"]
    n_nodes = len(lon)
    assert len(lat) == n_nodes
    edges = roads["edges"]
    n_edges = len(edges["from_index"])
    assert len(edges["to_index"]) == n_edges
    offsets = edges["coord_offsets"]
    assert len(offsets) == n_edges + 1 and offsets[0] == 0
    assert offsets[-1] * 2 == len(edges["coords"])
    coords = edges["coords"]
    for e in range(n_edges):
        first = coords[2 * offsets[e] : 2 * offsets[e] + 2]
        last = coords[2 * offsets[e + 1] - 2 : 2 * offsets[e + 1]]
        assert first == pytest.approx([lon[edges["from_index"][e]], lat[edges["from_index"][e]]])
        assert last == pytest.approx([lon[edges["to_index"][e]], lat[edges["to_index"][e]]])
    # The three friends sit mid-edge: three virtual nodes, placed last.
    # Roads coordinates are rounded to 1e-6 degrees.
    snapped = {(round(f["snapped_lon"], 6), round(f["snapped_lat"], 6)) for f in body["friends"]}
    assert set(zip(lon[-3:], lat[-3:])) == snapped

    m = body["meeting"]
    meeting_index = next(
        i for i in range(n_nodes)
        if abs(lon[i] - m["lon"]) < 1e-6 and abs(lat[i] - m["lat"]) < 1e-6
    )
    assert [p["friendId"] for p in playback["friends"]] == ["f_1", "f_2", "f_3"]
    for p, f in zip(playback["friends"], body["friends"], strict=True):
        assert p["color"] == f["color"]
        settle, steps = p["settleNode"], p["settleStep"]
        assert len(settle) == len(steps) == len(p["settleDist"]) == len(p["settlePredEdge"])
        assert len(settle) == f["visited_nodes"]
        assert all(0 <= i < n_nodes for i in settle)
        assert steps == sorted(steps) and steps[-1] <= p["stepCount"]
        assert p["settlePredEdge"][0] == -1
        seen = {settle[0]}
        for node, edge in zip(settle[1:], p["settlePredEdge"][1:]):
            assert edges["to_index"][edge] == node
            assert edges["from_index"][edge] in seen
            seen.add(node)
        dist = dict(zip(settle, p["settleDist"]))
        assert dist[meeting_index] == pytest.approx(f["duration_s"])

        assert p["discoverNode"][0] == settle[0] and p["discoverStep"][0] == 0
        assert len(set(p["discoverNode"])) == len(p["discoverNode"])
        assert set(p["discoverNode"]) >= set(settle)
        assert p["discoverStep"] == sorted(p["discoverStep"])


def test_same_request_reuses_run_and_events_page(client):
    first = client.post("/api/meeting/solve", json=_request(THREE)).json()
    again = client.post("/api/meeting/solve", json=_request(THREE)).json()
    assert again["run_id"] == first["run_id"]
    other = client.post("/api/meeting/solve", json=_request(THREE, "minimax")).json()
    assert other["run_id"] != first["run_id"]

    run = first["run_id"]
    page = client.get(f"/api/runs/{run}/events", params={"friend_id": "f_2", "limit": 5}).json()
    total = page["total"]
    assert total > 10 and len(page["events"]) == 5
    assert page["events"][0]["type"] == "INIT" and page["events"][0]["seq"] == 0
    assert all(e["friend_id"] == "f_2" for e in page["events"])
    tail = client.get(
        f"/api/runs/{run}/events", params={"friend_id": "f_2", "offset": total - 2, "limit": 10}
    ).json()
    assert [e["seq"] for e in tail["events"]] == [total - 2, total - 1]
    assert tail["events"][-1]["type"] == "FINISHED"

    params = {"friend_id": "f_2", "limit": 10001}
    assert client.get(f"/api/runs/{run}/events", params=params).status_code == 422
    assert client.get(f"/api/runs/{run}/events", params={"friend_id": "nobody"}).status_code == 404
    for what in ("result", "roads", "playback"):
        assert client.get(f"/api/runs/nope/{what}").status_code == 404
    assert client.get("/api/runs/nope/events", params={"friend_id": "f_1"}).status_code == 404


def test_large_responses_are_gzipped(client):
    req = _request(THREE)
    run = client.post("/api/meeting/solve", json=req).json()["run_id"]
    r = client.get(f"/api/runs/{run}/roads", headers={"Accept-Encoding": "gzip"})
    assert r.headers["content-encoding"] == "gzip"


def _get_raw(client, url):
    r = client.get(url, headers={"Accept-Encoding": "gzip"})
    assert r.status_code == 200
    assert r.headers["content-type"] == "application/octet-stream"
    assert r.headers["content-encoding"] == "gzip"
    return r.content


def _get_bin(client, url):
    """A v2 bundle decoded into the v1 arrays (playback also reads the run's roads)."""
    data = _get_raw(client, url)
    _, meta = decode_bundle(data)
    if meta["kind"] == "roads":
        return decode_roads(data), meta
    roads = decode_roads(_get_raw(client, url.replace("playback.bin", "roads.bin")))
    friends, meta = decode_playback(data, roads["edgeFrom"], roads["edgeTo"],
                                    len(roads["nodeLon"]))
    arrays = {f"{i}.{k}": v for i, f in enumerate(friends) for k, v in f.items()
              if isinstance(v, np.ndarray)}
    return arrays, meta


def test_bundles_without_gzip_support_are_identity(client):
    req = _request(THREE)
    run = client.post("/api/meeting/solve", json=req).json()["run_id"]
    for name in ("roads.bin", "playback.bin"):
        plain = client.get(f"/api/runs/{run}/{name}", headers={"Accept-Encoding": "identity"})
        assert "content-encoding" not in plain.headers
        zipped = client.get(f"/api/runs/{run}/{name}", headers={"Accept-Encoding": "gzip"})
        assert zipped.content == plain.content


def test_roads_bin_matches_roads_json_and_is_gzipped(client):
    req = _request(THREE)
    run = client.post("/api/meeting/solve", json=req).json()["run_id"]
    roads = client.get(f"/api/runs/{run}/roads").json()
    arrays, meta = _get_bin(client, f"/api/runs/{run}/roads.bin")

    assert meta["kind"] == "roads" and meta["unit"] == 1e-6
    assert (meta["nodes"], meta["edges"]) == (len(roads["nodes"]["lon"]), len(roads["edges"]["from_index"]))
    close = {"rtol": 0, "atol": 1e-9}  # both on the 1e-6 degree grid
    assert np.allclose(arrays["nodeLon"], roads["nodes"]["lon"], **close)
    assert np.allclose(arrays["nodeLat"], roads["nodes"]["lat"], **close)
    assert np.allclose(arrays["coords"], roads["edges"]["coords"], **close)
    edges = roads["edges"]
    assert arrays["edgeFrom"].tolist() == edges["from_index"]
    assert arrays["edgeTo"].tolist() == edges["to_index"]
    assert arrays["coordOffsets"].tolist() == edges["coord_offsets"]


def test_playback_bin_matches_playback_json_and_is_gzipped(client):
    req = _request(THREE)
    run = client.post("/api/meeting/solve", json=req).json()["run_id"]
    playback = client.get(f"/api/runs/{run}/playback").json()
    arrays, meta = _get_bin(client, f"/api/runs/{run}/playback.bin")

    assert meta == {
        "kind": "playback",
        "distScale": 1000.0,
        "friends": [
            {"friendId": p["friendId"], "color": p["color"], "stepCount": p["stepCount"]}
            for p in playback["friends"]
        ],
    }
    fields = ["settleNode", "settleStep", "settleDist", "settlePredEdge", "discoverNode",
              "discoverStep"]
    assert sorted(arrays) == sorted(
        f"{i}.{name}" for i in range(len(playback["friends"])) for name in fields
    )
    for i, p in enumerate(playback["friends"]):
        for name in fields:
            arr = arrays[f"{i}.{name}"]
            if name == "settleDist":
                assert np.allclose(arr, p[name], rtol=0, atol=0.0005)  # millimetres
            else:
                assert arr.tolist() == p[name], name


def test_json_stays_gzipped_and_bin_endpoints_404_for_unknown_run(client):
    req = _request(THREE)
    run = client.post("/api/meeting/solve", json=req).json()["run_id"]
    for what in ("roads", "playback"):
        r = client.get(f"/api/runs/{run}/{what}", headers={"Accept-Encoding": "gzip"})
        assert r.headers["content-encoding"] == "gzip"
        assert client.get(f"/api/runs/nope/{what}.bin").status_code == 404


# --- route (single source -> target) ------------------------------------------------

# A one-way road P -> Q about 500 m long, closed into a loop Q -> R -> S -> P (one-way too),
# with a two-way stub at P and at Q so both stay real intersections. About 10 km east of
# the grid, unconnected to it.
LOOP = {
    "P": (121.100, 25.050), "Q": (121.105, 25.050), "R": (121.105, 25.055),
    "S": (121.100, 25.055), "P0": (121.100, 25.049), "Q0": (121.105, 25.049),
}
LOOP_EDGES = [("P", "Q", "yes"), ("Q", "R", "yes"), ("R", "S", "yes"), ("S", "P", "yes"),
              ("P", "P0", "no"), ("Q", "Q0", "no")]


def _loop_rows():
    ids = {k: 300 + n for n, k in enumerate(LOOP)}
    return [
        {"u": ids[a], "v": ids[b], "id": 600 + k, "highway": "residential",
         "name": f"loop {k}", "oneway": oneway,
         "geometry": LineString([LOOP[a], LOOP[b]])}
        for k, (a, b, oneway) in enumerate(LOOP_EDGES)
    ]


@pytest.fixture
def loop_client(tmp_path, monkeypatch):
    path = tmp_path / "loop_cache"
    _write_cache(path, _loop_rows())
    monkeypatch.setenv("TRN_CACHE_DIR", str(path))
    with TestClient(app) as c:
        yield c


def _pt(lon, lat):
    return {"lat": lat, "lng": lon}


def _route(client, src, dst):
    return client.post("/api/algorithm/dijkstra", json={"source": _pt(*src), "target": _pt(*dst)})


NEAR_SRC = (121.0012, 25.0001)
NEAR_DST = (121.0040, 25.0001)


def _expected_route(cache_dir, src, dst):
    graph = RoadGraph.load(cache_dir)
    region = graph.region_for_points([src, dst], 5000)
    overlay = snap_friends(graph, region, [("source", *src), ("target", *dst)])
    adjacency = overlay.apply(region.adjacency())
    s, t = overlay.results["source"].node_id, overlay.results["target"].node_id
    return overlay, adjacency, s, t


def test_route_matches_direct_dijkstra_and_stops_early(client, cache):
    r = _route(client, NEAR_SRC, NEAR_DST)
    assert r.status_code == 200
    body = r.json()
    overlay, adjacency, s, t = _expected_route(cache[0], NEAR_SRC, NEAR_DST)
    expected = Dijkstra().run(adjacency, s, target=t)
    _, edge_ids, distance = expected.path(t)
    full = Dijkstra().run(adjacency, s)

    assert body["status"] == "ok" and body["kind"] == "route"
    assert body["distance_m"] == pytest.approx(distance)
    snapped_t = overlay.results["target"]
    assert body["path"] == PlaygroundService._path_coords(
        overlay, edge_ids, (snapped_t.snapped_lon, snapped_t.snapped_lat))
    src, dst = body["source"], body["target"]
    assert body["path"][0] == pytest.approx([src["snapped_lon"], src["snapped_lat"]], abs=1e-9)
    assert body["path"][-1] == pytest.approx([dst["snapped_lon"], dst["snapped_lat"]], abs=1e-9)
    assert src["snap_distance_m"] < 20 and dst["snap_distance_m"] < 20
    assert body["visited_nodes"] == expected.visited_nodes
    assert body["visited_nodes"] < full.visited_nodes
    assert body["explored_edges"] == expected.explored_edges
    assert body["execution_time_ms"] >= 0
    assert len(body["region_bbox"]) == 4
    assert body["notes"] == ["未考慮轉彎限制", "結果只限分析區域內"]

    again = _route(client, NEAR_SRC, NEAR_DST).json()
    assert again["run_id"] == body["run_id"]
    assert client.get(f"/api/runs/{body['run_id']}/result").json() == body
    meeting = client.post("/api/meeting/solve", json=_request(THREE)).json()
    assert meeting["run_id"] != body["run_id"]


def test_route_same_point_has_zero_distance(client):
    body = _route(client, NEAR_SRC, NEAR_SRC).json()
    assert body["status"] == "ok"
    assert body["distance_m"] == 0
    assert body["path"] == [[body["target"]["snapped_lon"], body["target"]["snapped_lat"]]]


def test_route_respects_one_way(loop_client):
    near_p, near_q = (121.1012, 25.0501), (121.1038, 25.0501)
    forward = _route(loop_client, near_p, near_q).json()
    backward = _route(loop_client, near_q, near_p).json()
    assert forward["status"] == backward["status"] == "ok"
    assert forward["distance_m"] < 400
    assert backward["distance_m"] > 1500


def test_route_snap_failed_names_source_or_target(client):
    far = (121.005, 25.010 + 0.02)
    body = _route(client, NEAR_SRC, far).json()
    assert body["status"] == "snap_failed"
    assert [f["friend_id"] for f in body["friends"]] == ["target"]
    assert body["friends"][0]["name"] == "終點"
    assert body["message"] == "「終點」的位置不在路邊，請他重新放一次"

    body = _route(client, far, NEAR_SRC).json()
    assert body["friends"][0]["name"] == "起點"
    assert "「起點」" in body["message"]


def test_route_to_island_is_unreachable(client):
    body = _route(client, NEAR_SRC, (121.031, 25.0001)).json()
    assert body == {
        "status": "unreachable",
        "friend_ids": ["target"],
        "message": "從起點無法到達終點",
    }


def test_route_run_serves_result_roads_playback_and_events(client):
    body = _route(client, NEAR_SRC, NEAR_DST).json()
    run = body["run_id"]
    roads = client.get(f"/api/runs/{run}/roads").json()
    assert len(roads["nodes"]["lon"]) > 0
    arrays, meta = _get_bin(client, f"/api/runs/{run}/roads.bin")
    assert meta["kind"] == "roads" and len(arrays["nodeLon"]) == len(roads["nodes"]["lon"])

    playback = client.get(f"/api/runs/{run}/playback").json()
    assert [p["friendId"] for p in playback["friends"]] == ["source"]
    p = playback["friends"][0]
    assert len(p["settleNode"]) == body["visited_nodes"]
    arrays, meta = _get_bin(client, f"/api/runs/{run}/playback.bin")
    assert meta == {
        "kind": "playback",
        "distScale": 1000.0,
        "friends": [{"friendId": "source", "color": "#00E5FF", "stepCount": p["stepCount"]}],
    }
    assert arrays["0.settleNode"].tolist() == p["settleNode"]

    page = client.get(f"/api/runs/{run}/events", params={"friend_id": "source"}).json()
    assert page["events"][0]["type"] == "INIT"
    assert page["events"][-1]["type"] == "PATH_RECONSTRUCTED"


# --- long roads and separate islands (#32) ------------------------------------------

# A 30 km straight two-way road with intersections only at its ends (stubs keep them
# real), far south of everything else. Near its east part, 250 m north of a probe
# point, a short separate road; the long road is 60 m south of that probe.
LONG_A, LONG_MID, LONG_B = (121.5, 23.5), (121.65, 23.5), (121.8, 23.5)
M_PER_DEG_LAT_23_5 = 110_770.0
PROBE_LAT = 23.5 + 60 / M_PER_DEG_LAT_23_5
SHORT_LAT = PROBE_LAT + 250 / M_PER_DEG_LAT_23_5


def _long_rows():
    def row(u, v, k, coords):
        return {"u": u, "v": v, "id": 700 + k, "highway": "primary", "name": f"long {k}",
                "geometry": LineString(coords)}

    return [
        row(700, 701, 1, [LONG_A, LONG_MID, LONG_B]),
        row(700, 702, 2, [LONG_A, (121.5, 23.49)]),
        row(701, 703, 3, [LONG_B, (121.8, 23.49)]),
        row(704, 705, 4, [(121.749, SHORT_LAT), (121.751, SHORT_LAT)]),
    ]


@pytest.fixture
def long_cache(tmp_path):
    path = tmp_path / "long_cache"
    _write_cache(path, _long_rows())
    return path


@pytest.fixture
def long_client(long_cache, monkeypatch):
    monkeypatch.setenv("TRN_CACHE_DIR", str(long_cache))
    with TestClient(app) as c:
        yield c


MID_LAT = 23.5 + 55 / M_PER_DEG_LAT_23_5


def test_friends_near_the_middle_of_a_long_road_snap_and_meet(long_client):
    friends = [_friend("f_a", "A", 121.64, MID_LAT), _friend("f_b", "B", 121.66, MID_LAT)]
    body = long_client.post("/api/meeting/solve", json=_request(friends)).json()
    assert body["status"] == "ok", body
    for f in body["friends"]:
        assert f["snap_distance_m"] == pytest.approx(55, abs=2)


def test_route_near_the_middle_of_a_long_road(long_client):
    body = _route(long_client, (121.64, MID_LAT), (121.66, MID_LAT)).json()
    assert body["status"] == "ok", body
    assert body["source"]["snap_distance_m"] == pytest.approx(55, abs=2)
    assert body["distance_m"] == pytest.approx(2040, rel=0.02)


def test_snap_picks_the_globally_nearest_road_not_a_nearer_region_one(long_client):
    friends = [_friend("f_a", "A", 121.7495, PROBE_LAT), _friend("f_b", "B", 121.7505, PROBE_LAT)]
    body = long_client.post("/api/meeting/solve", json=_request(friends)).json()
    assert body["status"] == "ok", body
    for f in body["friends"]:
        assert f["snap_distance_m"] == pytest.approx(60, abs=2)
        assert f["snapped_lat"] == pytest.approx(23.5, abs=1e-4), "on the long road"


def test_graph_labels_weakly_connected_components(cache):
    graph = RoadGraph.load(cache[0])
    # Grid nodes 2 = (0, 1) and 5 = (1, 1) are intersections; 100 / 101 end the island road.
    comp = graph.component_of(np.array([2, 5, 100, 101], dtype=np.int64))
    assert comp[0] == comp[1]
    assert comp[2] == comp[3]
    assert comp[0] != comp[2]


@pytest.fixture
def counting_service(cache, monkeypatch):
    import app.service as service_mod

    calls = {"regions": 0, "solve": 0, "search": 0}
    real_region, real_solve = RoadGraph.region, service_mod.meeting_from_results
    real_search = service_mod.search

    def region(self, *a, **kw):
        calls["regions"] += 1
        return real_region(self, *a, **kw)

    def solve(*a, **kw):
        calls["solve"] += 1
        return real_solve(*a, **kw)

    def search(*a, **kw):
        calls["search"] += 1
        return real_search(*a, **kw)

    monkeypatch.setattr(RoadGraph, "region", region)
    monkeypatch.setattr(service_mod, "meeting_from_results", solve)
    monkeypatch.setattr(service_mod, "search", search)
    return PlaygroundService(cache[0]), calls


def test_friends_on_different_islands_are_unreachable_after_one_region(counting_service):
    svc, calls = counting_service
    island = _friend("f_isl", "島民", 121.031, 25.0001)
    body = svc.solve([*THREE[:2], island])
    assert body == {
        "status": "unreachable",
        "friend_ids": ["f_isl"],
        "message": "「島民」所在位置無法到達其他人",
    }
    assert calls["regions"] == 1
    assert calls["solve"] <= 1


def test_island_tie_reports_friends_outside_the_first_friends_component(counting_service):
    svc, calls = counting_service
    friends = [THREE[0], _friend("f_isl", "島民", 121.031, 25.0001)]
    body = svc.solve(friends)
    assert body["status"] == "unreachable" and body["friend_ids"] == ["f_isl"]
    assert calls["regions"] == 1


def test_route_across_islands_is_unreachable_after_one_region(counting_service):
    svc, calls = counting_service
    body = svc.route(_pt(*NEAR_SRC), _pt(121.031, 25.0001))
    assert body == {
        "status": "unreachable",
        "friend_ids": ["target"],
        "message": "從起點無法到達終點",
    }
    assert calls["regions"] == 1
    assert calls["search"] <= 1


def test_route_rejects_bad_requests_and_needs_cache(client, tmp_path, monkeypatch):
    bad = {"source": {"lat": 91, "lng": 121.0}, "target": _pt(*NEAR_DST)}
    assert client.post("/api/algorithm/dijkstra", json=bad).status_code == 422
    assert client.post("/api/algorithm/dijkstra", json={"source": _pt(*NEAR_SRC)}).status_code == 422

    monkeypatch.setenv("TRN_CACHE_DIR", str(tmp_path / "nothing"))
    with TestClient(app) as c:
        assert _route(c, NEAR_SRC, NEAR_DST).status_code == 503


# --- run reuse on rename, lean run cache, thread safety (#33) -----------------------


def _shifted(i):
    """THREE moved north by ``i + 1`` steps of about 2 m, still next to the grid roads."""
    dy = 0.00002 * (i + 1)
    return [dict(f, lat=f["lat"] + dy) for f in THREE]


def test_rename_and_recolour_reuse_the_run_without_resolving(counting_service):
    svc, calls = counting_service
    first = svc.solve(THREE)
    _, meta = decode_bundle(svc.playback_bundle(first["run_id"]))
    assert meta["friends"][0]["color"] == "#4285F4"
    assert calls["solve"] == 1

    renamed = [dict(THREE[0], name="阿明", color="#123456"), *THREE[1:]]
    again = svc.solve(renamed)
    assert calls["solve"] == 1, "a rename must not re-run the solve"
    assert again["run_id"] == first["run_id"]
    assert (again["friends"][0]["name"], again["friends"][0]["color"]) == ("阿明", "#123456")
    assert [f["name"] for f in again["friends"][1:]] == ["B", "C"]
    assert first["friends"][0]["name"] == "A", "earlier responses are not mutated"

    stored = svc.result(first["run_id"])
    assert (stored["friends"][0]["name"], stored["friends"][0]["color"]) == ("阿明", "#123456")
    again["friends"][0]["name"] = "mutated by caller"
    assert svc.result(first["run_id"])["friends"][0]["name"] == "阿明"

    _, meta = decode_bundle(svc.playback_bundle(first["run_id"]))
    assert [f["color"] for f in meta["friends"]] == ["#123456", "#DB4437", "#0F9D58"]
    assert svc.playback(first["run_id"])["friends"][0]["color"] == "#123456"


def test_recolour_refreshes_the_prebuilt_gzipped_playback(cache):
    import gzip

    svc = PlaygroundService(cache[0])
    first = svc.solve(THREE)
    _, meta = decode_bundle(gzip.decompress(svc.gzipped_bundle(first["run_id"], "playback.bin")))
    assert meta["friends"][0]["color"] == "#4285F4"
    svc.solve([dict(THREE[0], color="#123456"), *THREE[1:]])
    _, meta = decode_bundle(gzip.decompress(svc.gzipped_bundle(first["run_id"], "playback.bin")))
    assert meta["friends"][0]["color"] == "#123456"


def test_rename_over_http_keeps_run_id_and_moving_a_friend_does_not(client):
    first = client.post("/api/meeting/solve", json=_request(THREE)).json()
    renamed = [dict(THREE[0], name="阿明"), *THREE[1:]]
    again = client.post("/api/meeting/solve", json=_request(renamed)).json()
    assert again["run_id"] == first["run_id"] and again["friends"][0]["name"] == "阿明"
    assert client.get(f"/api/runs/{first['run_id']}/result").json() == again

    moved = [dict(THREE[0], lng=THREE[0]["lng"] + 0.0005), *THREE[1:]]
    other = client.post("/api/meeting/solve", json=_request(moved)).json()
    assert other["status"] == "ok" and other["run_id"] != first["run_id"]


def test_run_cache_keeps_only_encoded_bundles(cache):
    svc = PlaygroundService(cache[0])
    run_id = svc.solve(THREE)["run_id"]
    roads, playback = svc.roads(run_id), svc.playback(run_id)
    svc.roads_bundle(run_id)
    svc.playback_bundle(run_id)
    # The gzipped ones may already be there: they are prebuilt in the background.
    cached = set(svc._runs[run_id]._cache)
    assert {"roads.bin", "playback.bin"} <= cached
    assert cached <= {"roads.bin", "playback.bin", "roads.bin.gz", "playback.bin.gz"}
    assert json.dumps(svc.roads(run_id)) == json.dumps(roads)
    assert json.dumps(svc.playback(run_id)) == json.dumps(playback)
    assert svc.roads_bundle(run_id) is svc.roads_bundle(run_id)


def test_concurrent_solves_and_bundles_never_500(client, monkeypatch):
    import threading
    from concurrent.futures import ThreadPoolExecutor

    monkeypatch.setattr(app.state.solve_limiter, "limit", 1000)
    prev_slots = app.state.solve_slots
    app.state.solve_slots = threading.BoundedSemaphore(16)
    try:
        early = [client.post("/api/meeting/solve", json=_request(_shifted(i))).json()["run_id"]
                 for i in range(3)]

        def call(job):
            kind, arg = job
            if kind == "solve":
                return client.post("/api/meeting/solve", json=_request(_shifted(arg)))
            return client.get(f"/api/runs/{early[arg % 3]}/{kind}")

        jobs = [("solve", i) for i in range(3, 18)]
        jobs += [(kind, i) for i in range(15) for kind in ("roads.bin", "playback.bin")]
        with ThreadPoolExecutor(max_workers=8) as pool:
            responses = list(pool.map(call, jobs))

        assert {r.status_code for r in responses} <= {200, 404}
        for r in responses:
            if r.status_code == 404:
                assert r.json()["detail"].startswith("找不到 ")
        solves = [r.json() for r, (kind, _) in zip(responses, jobs, strict=True) if kind == "solve"]
        assert all(b["status"] == "ok" for b in solves)
        # Bundle requests above may have just touched an early run (LRU), so evict for sure.
        from app.service import MAX_RUNS

        for i in range(18, 18 + MAX_RUNS):
            assert client.post("/api/meeting/solve", json=_request(_shifted(i))).status_code == 200
    finally:
        app.state.solve_slots = prev_slots
    for run in early:
        assert client.get(f"/api/runs/{run}/roads.bin").status_code == 404, "evicted"


def test_service_bundle_for_an_evicted_run_raises_run_not_found(cache):
    from app.service import MAX_RUNS, RunNotFoundError

    svc = PlaygroundService(cache[0])
    first = svc.solve(THREE)["run_id"]
    for i in range(MAX_RUNS):
        assert svc.solve(_shifted(i))["status"] == "ok"
    for fn in (svc.roads_bundle, svc.playback_bundle, svc.roads, svc.playback, svc.result):
        with pytest.raises(RunNotFoundError):
            fn(first)


# --- fixed destination (#43) --------------------------------------------------------

DEST = (121.0050, 25.0049)  # near the grid centre, next to the middle roads


def _fixed(friends, dest=DEST, **extra):
    return {"friends": friends, "destination": _pt(*dest), **extra}


def test_fixed_destination_distances_match_single_routes(client):
    body = client.post("/api/meeting/solve", json=_fixed(THREE, objective="minimax")).json()

    assert body["status"] == "ok", body
    assert body["objective"] == "fixed"
    assert body["tie_note"] == ""
    m = body["meeting"]
    assert (m["county"], m["district"]) == ("臺北市", "信義區")
    assert body["nearby_places"], "places within 500 m of the destination"
    assert [f["friend_id"] for f in body["friends"]] == ["f_1", "f_2", "f_3"]

    dists = []
    for f, sent in zip(body["friends"], THREE, strict=True):
        route = _route(client, (sent["lng"], sent["lat"]), DEST).json()
        assert route["status"] == "ok"
        assert f["distance_m"] == pytest.approx(route["distance_m"])
        assert (m["lon"], m["lat"]) == pytest.approx(
            (route["target"]["snapped_lon"], route["target"]["snapped_lat"]))
        assert f["name"] == sent["name"] and f["color"] == sent["color"]
        assert f["path"][0] == pytest.approx([f["snapped_lon"], f["snapped_lat"]], abs=1e-9)
        assert f["path"][-1] == pytest.approx([m["lon"], m["lat"]], abs=1e-9)
        assert f["visited_nodes"] > 0
        dists.append(f["distance_m"])
    assert body["total_distance_m"] == pytest.approx(sum(dists))
    assert body["max_distance_m"] == pytest.approx(max(dists))
    assert client.get(f"/api/runs/{body['run_id']}/result").json() == body


def test_fixed_destination_allows_one_friend_but_not_zero_or_twenty_one(client):
    body = client.post("/api/meeting/solve", json=_fixed(THREE[:1])).json()
    assert body["status"] == "ok" and len(body["friends"]) == 1
    assert body["total_distance_m"] == body["max_distance_m"] == body["friends"][0]["distance_m"]

    twenty_one = [_friend(f"f_{i}", str(i), 121.0, 25.0) for i in range(21)]
    reserved = [dict(THREE[0], friend_id="destination")]
    for friends in ([], twenty_one, [THREE[0], THREE[0]], reserved):
        assert client.post("/api/meeting/solve", json=_fixed(friends)).status_code == 422
    assert client.post("/api/meeting/solve", json=_request(THREE[:1])).status_code == 422
    bad = _fixed(THREE[:1])
    bad["destination"]["lat"] = 91
    assert client.post("/api/meeting/solve", json=bad).status_code == 422


def test_fixed_destination_far_from_roads_is_snap_failed(client):
    body = client.post("/api/meeting/solve", json=_fixed(THREE, (121.005, 25.030))).json()
    assert body["status"] == "snap_failed"
    assert [f["friend_id"] for f in body["friends"]] == ["destination"]
    assert body["friends"][0]["name"] == "目的地"
    assert body["message"] == "「目的地」的位置不在路邊，請他重新放一次"


def test_fixed_destination_friend_on_island_is_unreachable(client):
    island = _friend("f_isl", "島民", 121.031, 25.0001)
    body = client.post("/api/meeting/solve", json=_fixed([*THREE[:2], island])).json()
    assert body == {
        "status": "unreachable",
        "friend_ids": ["f_isl"],
        "message": "「島民」所在位置無法到達目的地",
    }

    on_island = client.post("/api/meeting/solve", json=_fixed(THREE[:2], (121.031, 25.0001)))
    assert on_island.json() == {
        "status": "unreachable",
        "friend_ids": ["f_1", "f_2"],
        "message": "「A、B」所在位置無法到達目的地",
    }


def test_fixed_destination_retries_with_a_larger_region(client):
    friends = [_friend("f_a", "A", 121.2005, 25.0001)]
    body = client.post("/api/meeting/solve", json=_fixed(friends, (121.2035, 25.0001))).json()
    assert body["status"] == "ok", body
    assert body["region_bbox"][3] > 25.08
    assert body["friends"][0]["distance_m"] > 8000


def test_fixed_destination_cache_key_and_rename(client):
    first = client.post("/api/meeting/solve", json=_fixed(THREE)).json()
    meeting = client.post("/api/meeting/solve", json=_request(THREE)).json()
    other = client.post("/api/meeting/solve", json=_fixed(THREE, (121.0050, 25.0001))).json()
    assert len({first["run_id"], meeting["run_id"], other["run_id"]}) == 3
    assert other["status"] == "ok" and other["meeting"] != first["meeting"]

    renamed = [dict(THREE[0], name="阿明", color="#123456"), *THREE[1:]]
    again = client.post("/api/meeting/solve", json=_fixed(renamed)).json()
    assert again["run_id"] == first["run_id"]
    assert again["objective"] == "fixed"
    assert (again["friends"][0]["name"], again["friends"][0]["color"]) == ("阿明", "#123456")
    assert client.get(f"/api/runs/{first['run_id']}/result").json() == again
    _, meta = _get_bin(client, f"/api/runs/{first['run_id']}/playback.bin")
    assert [f["color"] for f in meta["friends"]] == ["#123456", "#DB4437", "#0F9D58"]


def test_fixed_destination_cache_hit_does_not_resolve(counting_service):
    svc, calls = counting_service
    dest = {"lat": DEST[1], "lng": DEST[0]}
    first = svc.solve_fixed(THREE, dest)
    assert calls["search"] == 3, "one early-stopping Dijkstra per friend"
    assert calls["solve"] == 0
    again = svc.solve_fixed(THREE, dest)
    assert again["run_id"] == first["run_id"] and calls["search"] == 3


def test_place_suggestions_include_county_and_district(client):
    r = client.get("/api/places/suggest", params={"q": "", "center": "121.005,25.005"})

    assert r.status_code == 200
    body = r.json()
    assert list(body) == ["suggestions"]
    assert [p["name"] for p in body["suggestions"]] == ["象山", "北海岸"]
    xiangshan, coast = body["suggestions"]
    assert set(xiangshan) == {"name", "category", "lng", "lat", "county", "district"}
    assert xiangshan["category"] == "景點"
    assert (xiangshan["lng"], xiangshan["lat"]) == pytest.approx((121.018, 24.995))
    assert (xiangshan["county"], xiangshan["district"]) == ("臺北市", "信義區")
    assert coast["category"] == "景點"
    assert (coast["county"], coast["district"]) == (None, None)


def test_place_suggestions_reject_bad_center_viewbox_and_long_query(client):
    bad_center = client.get("/api/places/suggest", params={"center": "181,25"})
    bad_viewbox = client.get(
        "/api/places/suggest",
        params={"center": "121.5,25.0", "viewbox": "121.8,24.9,121.4,25.3"},
    )
    long_query = client.get(
        "/api/places/suggest", params={"center": "121.5,25.0", "q": "x" * 101}
    )

    assert bad_center.status_code == 422
    assert bad_viewbox.status_code == 422
    assert long_query.status_code == 422


def test_place_suggestions_are_empty_when_no_data_is_loaded(tmp_path, monkeypatch):
    monkeypatch.setenv("TRN_CACHE_DIR", str(tmp_path / "nothing"))
    with TestClient(app) as c:
        r = c.get("/api/places/suggest", params={"center": "121.5,25.0"})

    assert r.status_code == 200
    assert r.json() == {"suggestions": []}


def test_fixed_destination_run_serves_roads_and_playback_bins(client):
    body = client.post("/api/meeting/solve", json=_fixed(THREE)).json()
    run = body["run_id"]
    roads, _ = _get_bin(client, f"/api/runs/{run}/roads.bin")
    assert len(roads["nodeLon"]) > 0
    arrays, meta = _get_bin(client, f"/api/runs/{run}/playback.bin")
    assert [f["friendId"] for f in meta["friends"]] == ["f_1", "f_2", "f_3"]
    for i, f in enumerate(body["friends"]):
        assert len(arrays[f"{i}.settleNode"]) == f["visited_nodes"]


FRONTEND_FIXTURE = Path(__file__).resolve().parents[1] / "frontend/src/api/fixtures/run_v2.json"


def _frontend_fixture(client) -> dict:
    """Bytes the backend serves and the JSON debug views of the same run (the decoder's
    expected output); the frontend's bundle tests read this file."""
    import base64

    req = _request(THREE)
    run = client.post("/api/meeting/solve", json=req).json()["run_id"]
    raw = {name: _get_raw(client, f"/api/runs/{run}/{name}")
           for name in ("roads.bin", "playback.bin")}
    return {
        "roadsBin": base64.b64encode(raw["roads.bin"]).decode(),
        "playbackBin": base64.b64encode(raw["playback.bin"]).decode(),
        "roads": client.get(f"/api/runs/{run}/roads").json(),
        "playback": client.get(f"/api/runs/{run}/playback").json(),
    }


def test_frontend_bundle_fixture_is_current(client):
    """Regenerate with: TRN_WRITE_FIXTURE=1 pytest tests/test_api.py -k frontend_bundle"""
    fixture = _frontend_fixture(client)
    if os.environ.get("TRN_WRITE_FIXTURE"):
        FRONTEND_FIXTURE.parent.mkdir(exist_ok=True)
        FRONTEND_FIXTURE.write_text(json.dumps(fixture, ensure_ascii=False) + "\n")
    stored = json.loads(FRONTEND_FIXTURE.read_text())
    # Distances in the JSON view can differ in the last bits between PROJ / GEOS builds;
    # the bundles round them to millimetres.
    for doc in (stored, fixture):
        dists = [f.pop("settleDist") for f in doc["playback"]["friends"]]
        doc["dists"] = dists
    for a, b in zip(stored.pop("dists"), fixture.pop("dists"), strict=True):
        assert a == pytest.approx(b, abs=1e-6)
    assert stored == fixture


# --- local_geocode short-circuit precision & upstream fallback (R4.4) ----------------


class _StubGeocoder:
    def __init__(self, results=None, error=None):
        self.results = results if results is not None else []
        self.error = error
        self.queries = []

    def search(self, q, viewbox=None):
        self.queries.append(q)
        if self.error is not None:
            raise self.error
        return self.results


def test_has_exact_local_match_allows_canonical_sources_only():
    # Canonical sources match exact forms (including metro & admin area variants).
    assert has_exact_local_match("台北車站", [{"name": "臺北車站", "category": "捷運站"}])
    assert has_exact_local_match("西門", [{"name": "西門站", "category": "捷運站"}])
    assert has_exact_local_match("信義區", [{"name": "臺北市信義區", "category": "區域"}])
    assert has_exact_local_match("象山", [{"name": "象山", "category": "景點"}])
    assert has_exact_local_match("大安森林公園", [{"name": "大安森林公園", "category": "公園"}])
    assert has_exact_local_match("公館", [{"name": "公館", "category": "地標"}])

    # Partial / substring canonical hits must NOT short-circuit.
    assert not has_exact_local_match(
        "台中車站", [{"name": "臺中車站機關車庫遺構", "category": "景點"}]
    )
    assert not has_exact_local_match(
        "桃園機場", [{"name": "桃園機場塔台園區", "category": "公園"}]
    )
    assert not has_exact_local_match("台北", [{"name": "臺北車站", "category": "捷運站"}])
    assert not has_exact_local_match("義區", [{"name": "臺北市信義區", "category": "區域"}])

    # Generic shops and restaurants NEVER short-circuit, even on exact name match.
    for shop_cat in ("餐廳", "咖啡廳", "咖啡店", "便利商店", "火鍋", "燒肉"):
        assert not has_exact_local_match("西門町", [{"name": "西門町", "category": shop_cat}])


def test_local_geocode_evaluates_exact_match_before_limit_cap(cache, monkeypatch):
    import app.local_suggest as local_suggest_mod

    svc = PlaygroundService(cache[0])
    six_stations = [
        {"name": f"中山分站{i}站", "category": "捷運站", "lng": 121.0 + i * 0.001, "lat": 25.0}
        for i in range(6)
    ]
    monkeypatch.setattr(local_suggest_mod, "suggest_landmarks", lambda *a, **kw: [])
    monkeypatch.setattr(local_suggest_mod, "suggest_metro_stations", lambda *a, **kw: six_stations)
    monkeypatch.setattr(local_suggest_mod, "rank_admin_areas", lambda *a, **kw: [])
    monkeypatch.setattr(
        local_suggest_mod,
        "rank_places",
        lambda *a, **kw: [{"name": "中山", "category": "景點", "lng": 121.005, "lat": 25.005}],
    )
    local, exact = svc.search_local_geocode("中山", 121.005, 25.005)
    assert exact is True
    assert len(local) == 5
    assert local[0]["name"] == "中山"


def _use_geocoder(stub):
    app.dependency_overrides[get_geocoder] = lambda: stub


def test_geocode_endpoint_short_circuits_only_for_exact_canonical_local_match(tmp_path, monkeypatch):
    path = tmp_path / "canonical_cache"
    _write_cache(path)
    places = gpd.read_parquet(path / "places.parquet")
    on_island_park = gpd.GeoDataFrame(
        {
            "place_id": ["node/998"],
            "name": ["測試公園"],
            "category": ["公園"],
            "category_ids": [""],
            "lon": [121.535],
            "lat": [25.030],
            "node_id": [-1],
        },
        geometry=[Point(121.535, 25.030)],
        crs="EPSG:4326",
    )
    save_places(gpd.pd.concat([places, on_island_park], ignore_index=True), path / "places.parquet")
    monkeypatch.setenv("TRN_CACHE_DIR", str(path))

    stub = _StubGeocoder(
        [{"name": "不該被呼叫", "address": "", "lat": 25.0, "lng": 121.0, "kind": None}]
    )
    _use_geocoder(stub)
    try:
        with TestClient(app) as c:
            for query, expected_name in (
                ("象山", "象山"),
                ("測試公園", "測試公園"),
                ("信義區", "臺北市信義區"),
                ("台北車站", "臺北車站"),
                ("台中車站", "臺中車站"),
            ):
                r = c.get("/api/geocode", params={"q": query})
                assert r.status_code == 200
                assert r.json()["results"][0]["name"] == expected_name
                assert stub.queries == []
    finally:
        app.dependency_overrides.pop(get_geocoder, None)


@pytest.mark.parametrize("query", ["海岸", "公園", "花蓮車站"])
def test_geocode_endpoint_calls_upstream_for_shops_and_substrings(tmp_path, monkeypatch, query):
    path = tmp_path / "shop_cache"
    _write_cache(path)
    places = gpd.read_parquet(path / "places.parquet")
    on_island_shop = gpd.GeoDataFrame(
        {
            "place_id": ["node/999"],
            "name": ["測試咖啡廳"],
            "category": ["咖啡廳"],
            "category_ids": ["cafe"],
            "lon": [121.5645],
            "lat": [25.0340],
            "node_id": [-1],
        },
        geometry=[Point(121.5645, 25.0340)],
        crs="EPSG:4326",
    )
    save_places(gpd.pd.concat([places, on_island_shop], ignore_index=True), path / "places.parquet")
    monkeypatch.setenv("TRN_CACHE_DIR", str(path))

    upstream = [
        {"name": "上游結果", "address": "臺北市", "lat": 25.04, "lng": 121.51, "kind": "railway:station"}
    ]
    stub = _StubGeocoder(results=upstream)
    _use_geocoder(stub)
    try:
        with TestClient(app) as c:
            for q in (query, "測試咖啡廳"):
                stub.queries.clear()
                r = c.get("/api/geocode", params={"q": q})
                assert r.status_code == 200
                assert r.json()["results"] == upstream
                assert stub.queries == [q]
    finally:
        app.dependency_overrides.pop(get_geocoder, None)


def test_geocode_endpoint_falls_back_to_local_on_upstream_unavailable_or_empty(tmp_path, monkeypatch):
    path = tmp_path / "fallback_cache"
    _write_cache(path)
    places = gpd.read_parquet(path / "places.parquet")
    on_island_shop = gpd.GeoDataFrame(
        {
            "place_id": ["node/999"],
            "name": ["測試咖啡廳"],
            "category": ["咖啡廳"],
            "category_ids": ["cafe"],
            "lon": [121.5645],
            "lat": [25.0340],
            "node_id": [-1],
        },
        geometry=[Point(121.5645, 25.0340)],
        crs="EPSG:4326",
    )
    save_places(gpd.pd.concat([places, on_island_shop], ignore_index=True), path / "places.parquet")
    monkeypatch.setenv("TRN_CACHE_DIR", str(path))

    with TestClient(app) as c:
        # Exact shop name ("測試咖啡廳") and substring attraction ("海岸") fall back on
        # GeocodeUnavailable or empty upstream [].
        for query, expected in (("測試咖啡廳", "測試咖啡廳"), ("海岸", "北海岸")):
            for stub in (_StubGeocoder(error=GeocodeUnavailable()), _StubGeocoder(results=[])):
                _use_geocoder(stub)
                try:
                    r = c.get("/api/geocode", params={"q": query})
                    assert r.status_code == 200
                    assert [item["name"] for item in r.json()["results"]] == [expected]
                    assert stub.queries == [query]
                finally:
                    app.dependency_overrides.pop(get_geocoder, None)

        # When both upstream fails and local is empty, still returns 502.
        stub = _StubGeocoder(error=GeocodeUnavailable())
        _use_geocoder(stub)
        try:
            r = c.get("/api/geocode", params={"q": "完全不存在的地方"})
            assert r.status_code == 502
        finally:
            app.dependency_overrides.pop(get_geocoder, None)


def test_rate_limited_solve_and_dijkstra_do_not_acquire_solve_slot(client, monkeypatch):
    class _SpySlots:
        def __init__(self):
            self.acquire_calls = 0

        def acquire(self, timeout=0.2):
            self.acquire_calls += 1
            return True

        def release(self):
            pass

    spy_slots = _SpySlots()
    prev_slots = app.state.solve_slots
    app.state.solve_slots = spy_slots
    try:
        solve_allow_calls = 0
        orig_solve_allow = app.state.solve_limiter.allow

        def counting_solve_allow(ip):
            nonlocal solve_allow_calls
            solve_allow_calls += 1
            return orig_solve_allow(ip)

        monkeypatch.setattr(app.state.solve_limiter, "allow", counting_solve_allow)
        monkeypatch.setattr(app.state.solve_limiter, "limit", 0)
        monkeypatch.setattr(app.state.dijkstra_limiter, "limit", 0)

        r_solve = client.post("/api/meeting/solve", json=_request(THREE))
        assert r_solve.status_code == 429
        assert r_solve.json()["detail"] == "操作太頻繁，請稍候幾秒再試"
        assert solve_allow_calls == 1
        assert spy_slots.acquire_calls == 0

        r_dijk = client.post(
            "/api/algorithm/dijkstra",
            json={
                "source": {"lat": 25.0, "lng": 121.5},
                "target": {"lat": 25.01, "lng": 121.51},
            },
        )
        assert r_dijk.status_code == 429
        assert r_dijk.json()["detail"] == "操作太頻繁，請稍候幾秒再試"
        assert spy_slots.acquire_calls == 0
    finally:
        app.state.solve_slots = prev_slots
