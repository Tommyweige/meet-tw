"""Selection follows the Taiwan main-island coastline.

The bounding box is only a fast reject. Open sea inside that box, and Penghu,
Kinmen, Matsu and the mainland, are outside the coastline.
"""

import importlib.util
from pathlib import Path

import pytest
from app.coverage import (
    MAX_LAT,
    MAX_LNG,
    MIN_LAT,
    MIN_LNG,
    bbox_string,
    contains,
    load_island_polygon,
)
from app.main import OFF_ISLAND_MESSAGE, app
from fastapi.testclient import TestClient

from tests.test_snap_check import _check, _point, _write_cache

# lng, lat. Taipei and the four shoreline extremes of Taiwan island.
INSIDE = [
    (121.517, 25.048),
    (120.0358, 23.1008),
    (122.0061, 25.0099),
    (121.5369, 25.2995),
    (120.8528, 21.9022),
    (121.4105, 25.1825),  # 漁人碼頭
    (120.5499, 24.3125),  # 高美濕地
    (120.2645, 22.6248),  # 西子灣海岸
    (121.6285, 24.0277),  # 七星潭邊
    (121.8632, 24.5955),  # 蘇澳港邊
]
# Ocean inside the old box, Penghu, Kinmen, Matsu, and the mainland.
OUTSIDE = [
    (120.2, 24.5),
    (120.35, 24.25),
    (120.05, 22.8),
    (119.566, 23.569),
    (118.317, 24.449),
    (119.95, 26.16),
    (120.49, 26.37),
    (118.089, 24.479),
    (116.0, 24.0),
    (121.0, 27.0),
]


@pytest.mark.parametrize(("lng", "lat"), INSIDE)
def test_contains_places_the_app_serves(lng, lat):
    assert contains(lng, lat) is True


@pytest.mark.parametrize(("lng", "lat"), OUTSIDE)
def test_contains_rejects_points_outside_the_box(lng, lat):
    assert contains(lng, lat) is False


def test_bbox_string_is_the_coastline_extent():
    assert bbox_string() == f"{MIN_LNG},{MIN_LAT},{MAX_LNG},{MAX_LAT}"
    # The strait west of Taichung is inside the extent and still not selectable.
    assert MIN_LNG <= 120.2 <= MAX_LNG
    assert MIN_LAT <= 24.5 <= MAX_LAT
    assert contains(120.2, 24.5) is False


@pytest.fixture
def client(tmp_path, monkeypatch):
    cache = _write_cache(tmp_path / "cache")
    monkeypatch.setenv("TRN_CACHE_DIR", str(cache))
    with TestClient(app) as c:
        yield c


@pytest.mark.parametrize(("lng", "lat"), INSIDE)
def test_snap_check_accepts_places_inside_the_coverage_box(client, lng, lat):
    response = _check(client, [_point("p", lng, lat)])
    assert response.status_code == 200


def test_off_island_message_is_the_short_refusal():
    assert OFF_ISLAND_MESSAGE == "不在台灣本島"


@pytest.mark.parametrize(("lng", "lat"), OUTSIDE)
def test_snap_check_rejects_places_outside_taiwan_island(client, lng, lat):
    response = _check(client, [_point("p", lng, lat)])
    assert response.status_code == 422
    if MIN_LNG <= lng <= MAX_LNG and MIN_LAT <= lat <= MAX_LAT:
        assert OFF_ISLAND_MESSAGE in response.text


def test_load_island_polygon_missing_file_explains_path_and_staging(tmp_path):
    missing = tmp_path / "frontend" / "src" / "map" / "taiwanMainIsland.json"
    with pytest.raises(FileNotFoundError) as exc_info:
        load_island_polygon(missing)
    message = str(exc_info.value)
    assert str(missing) in message
    assert "frontend/src/map/taiwanMainIsland.json" in message
    assert "staging" in message.lower()


def test_preprocess_osm_missing_coastline_returns_one_with_hint(tmp_path, monkeypatch, capsys):
    script_path = Path(__file__).resolve().parent.parent / "scripts" / "preprocess_osm.py"
    spec = importlib.util.spec_from_file_location("preprocess_osm", script_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    missing = tmp_path / "missing_taiwanMainIsland.json"
    fake_pbf = tmp_path / "x.osm.pbf"
    fake_pbf.write_bytes(b"fake")
    monkeypatch.setattr(module, "COASTLINE_PATH", missing)

    rc = module.main(["--pbf", str(fake_pbf), "--out", str(tmp_path / "out")])

    assert rc == 1
    stderr = capsys.readouterr().err
    assert str(missing) in stderr
    assert "frontend/src/map/taiwanMainIsland.json" in stderr
