import geopandas as gpd
import pytest
from app.places.build import (
    build_admin_areas,
    build_places,
    load_admin_areas,
    load_places,
    locate,
    nearest_places,
    save_admin_areas,
    save_places,
    suggest_places,
)
from pyproj import Geod
from shapely.geometry import Point, box


def _boundaries(rows):
    return gpd.GeoDataFrame(rows, geometry="geometry", crs="EPSG:4326")


def _b(osm_type, admin_level, name, geometry, id_=1):
    return {
        "id": id_,
        "osm_type": osm_type,
        "admin_level": admin_level,
        "name": name,
        "tags": None,
        "geometry": geometry,
    }


COUNTY_A = box(121.0, 25.0, 122.0, 26.0)
COUNTY_B = box(120.0, 22.0, 121.0, 23.0)


def test_districts_get_the_county_that_contains_them():
    boundaries = _boundaries(
        [
            _b("relation", "4", "臺北市", COUNTY_A, 1),
            _b("relation", "4", "屏東縣", COUNTY_B, 2),
            _b("relation", "7", "信義區", box(121.1, 25.1, 121.4, 25.4), 3),
            _b("relation", "8", "屏東市", box(120.1, 22.1, 120.4, 22.4), 4),
        ]
    )

    areas = build_admin_areas(boundaries)

    got = sorted(zip(areas["county"], areas["district"]))
    assert got == [("屏東縣", "屏東市"), ("臺北市", "信義區")]
    assert areas.crs.to_epsg() == 4326
    assert list(areas.columns) == ["county", "district", "geometry"]


def test_province_junk_ways_and_mainland_units_are_not_counties():
    # 福建省 covers the district; a nameless level-4 way and a level-5 city
    # also cover it. None of them is a county, so the district is dropped.
    everything = box(119.0, 24.0, 123.0, 27.0)
    boundaries = _boundaries(
        [
            _b("relation", "4", "福建省", everything, 1),
            _b("way", "4", None, everything, 2),
            _b("relation", "5", "泉州市", everything, 3),
            _b("relation", "4", "臺北市", COUNTY_A, 4),
            _b("relation", "7", "信義區", box(121.1, 25.1, 121.4, 25.4), 5),
            _b("relation", "7", "金沙鎮", box(119.5, 24.3, 119.7, 24.5), 6),
        ]
    )

    areas = build_admin_areas(boundaries)

    assert sorted(zip(areas["county"], areas["district"])) == [("臺北市", "信義區")]


def _two_district_areas():
    return build_admin_areas(
        _boundaries(
            [
                _b("relation", "4", "臺北市", COUNTY_A, 1),
                _b("relation", "7", "信義區", box(121.5, 25.0, 121.6, 25.1), 2),
                _b("relation", "7", "大安區", box(121.4, 25.0, 121.5, 25.1), 3),
            ]
        )
    )


def test_locate_finds_the_district_containing_the_point():
    areas = _two_district_areas()

    assert locate(areas, 121.5645, 25.0340) == ("臺北市", "信義區")
    assert locate(areas, 121.45, 25.05) == ("臺北市", "大安區")


def test_locate_returns_none_in_the_sea():
    areas = _two_district_areas()

    assert locate(areas, 122.5, 24.0) is None


def _pois(rows):
    base = {
        "osm_type": "node",
        "amenity": None,
        "shop": None,
        "leisure": None,
        "tourism": None,
        "geometry": Point(121.5, 25.0),
    }
    return gpd.GeoDataFrame(
        [{**base, **row} for row in rows], geometry="geometry", crs="EPSG:4326"
    )


def _categories(places):
    return dict(zip(places["place_id"], places["category"]))


def test_bubble_tea_chains_are_not_coffee_shops():
    pois = _pois(
        [
            {"id": 10, "name": "清心福全", "amenity": "cafe"},
            {"id": 11, "name": "50嵐", "shop": "coffee"},
            {"id": 12, "name": "精品咖啡", "amenity": "cafe", "cuisine": "bubble_tea"},
            {"id": 13, "name": "星巴克", "amenity": "cafe"},
        ]
    )
    places = build_places(pois)
    assert list(places["place_id"]) == ["node/13"]
    assert _categories(places) == {"node/13": "咖啡廳"}


def test_place_categories_use_traditional_chinese_labels():
    pois = _pois(
        [
            {"id": 1, "name": "鼎泰豐", "amenity": "restaurant"},
            {"id": 2, "name": "麥當勞", "amenity": "fast_food"},
            {"id": 3, "name": "咖啡A", "amenity": "cafe"},
            {"id": 4, "name": "咖啡B", "shop": "coffee"},
            {"id": 5, "name": "7-11", "shop": "convenience"},
            {"id": 6, "name": "大安森林公園", "leisure": "park"},
            {"id": 7, "name": "台北101觀景台", "tourism": "viewpoint"},
            {"id": 8, "name": "故宮", "tourism": "museum"},
            {"id": 9, "name": "象山", "tourism": "attraction"},
        ]
    )

    places = build_places(pois)

    assert _categories(places) == {
        "node/1": "餐廳",
        "node/2": "餐廳",
        "node/3": "咖啡廳",
        "node/4": "咖啡廳",
        "node/5": "便利商店",
        "node/6": "公園",
        "node/7": "景點",
        "node/8": "景點",
        "node/9": "景點",
    }
    assert list(places.columns) == [
        "place_id", "name", "category", "category_ids", "lon", "lat", "geometry"
    ]
    assert places.set_index("place_id").loc["node/1", "category_ids"] == "restaurant"


def test_first_matching_category_wins():
    pois = _pois(
        [
            {"id": 1, "name": "景觀餐廳", "amenity": "restaurant", "tourism": "attraction"},
            {"id": 2, "name": "公園咖啡", "shop": "coffee", "leisure": "park"},
        ]
    )

    assert _categories(build_places(pois)) == {"node/1": "餐廳", "node/2": "咖啡廳"}


def test_unmapped_tags_and_unnamed_places_are_dropped():
    pois = _pois(
        [
            {"id": 1, "name": "長椅", "amenity": "bench"},
            {"id": 2, "name": "髮廊", "shop": "hairdresser"},
            {"id": 3, "name": None, "amenity": "restaurant"},
            {"id": 4, "name": "", "amenity": "restaurant"},
            {"id": 5, "name": "留下", "amenity": "restaurant"},
        ]
    )

    assert list(build_places(pois)["place_id"]) == ["node/5"]


def test_polygon_place_becomes_a_point_inside_it():
    park = box(121.50, 25.00, 121.52, 25.02)
    pois = _pois([{"id": 9, "osm_type": "way", "name": "公園", "leisure": "park", "geometry": park}])

    places = build_places(pois)

    row = places.iloc[0]
    assert row["place_id"] == "way/9"
    assert row.geometry.geom_type == "Point"
    assert park.contains(row.geometry)
    assert (row["lon"], row["lat"]) == (row.geometry.x, row.geometry.y)


def test_duplicate_place_ids_are_kept_once():
    pois = _pois(
        [
            {"id": 1, "name": "鼎泰豐", "amenity": "restaurant"},
            {"id": 1, "name": "鼎泰豐", "amenity": "restaurant"},
            {"id": 1, "osm_type": "way", "name": "鼎泰豐", "amenity": "restaurant"},
        ]
    )

    assert sorted(build_places(pois)["place_id"]) == ["node/1", "way/1"]


ORIGIN = (121.5645, 25.0340)
GEOD = Geod(ellps="WGS84")


def _east_of_origin(metres):
    lon, lat, _ = GEOD.fwd(ORIGIN[0], ORIGIN[1], 90, metres)
    return Point(lon, lat)


def _places_at(distances):
    """One restaurant per (id, metres-east-of-origin) pair."""
    return build_places(
        _pois(
            [
                {"id": id_, "name": f"店{id_}", "amenity": "restaurant",
                 "geometry": _east_of_origin(metres)}
                for id_, metres in distances
            ]
        )
    )


def test_nearest_places_keeps_only_places_within_the_radius():
    places = _places_at([(1, 499.0), (2, 501.0)])

    result = nearest_places(places, *ORIGIN)

    assert [p["place_id"] for p in result] == ["node/1"]
    assert result[0]["distance_m"] == pytest.approx(499.0, abs=0.01)
    assert result[0]["name"] == "店1"
    assert result[0]["category"] == "餐廳"
    assert set(result[0]) == {"place_id", "name", "category", "lon", "lat", "distance_m"}


def test_nearest_places_sorts_by_distance_then_place_id():
    places = _places_at([(3, 300.0), (9, 100.0), (2, 100.0), (1, 200.0)])

    result = nearest_places(places, *ORIGIN)

    assert [p["place_id"] for p in result] == ["node/2", "node/9", "node/1", "node/3"]


def test_nearest_places_respects_limit():
    places = _places_at([(i, 10.0 * i) for i in range(1, 9)])

    result = nearest_places(places, *ORIGIN, limit=5)

    assert [p["place_id"] for p in result] == [f"node/{i}" for i in range(1, 6)]


def test_nearest_places_returns_the_nearest_twenty_by_default():
    places = _places_at([(i, 10.0 * i) for i in range(1, 25)])

    result = nearest_places(places, *ORIGIN)

    assert [p["place_id"] for p in result] == [f"node/{i}" for i in range(1, 21)]
    assert [p["distance_m"] for p in result] == sorted(p["distance_m"] for p in result)


def test_same_name_within_100_m_is_listed_once():
    pois = _pois(
        [
            {"id": 1, "osm_type": "way", "name": "台北101", "tourism": "attraction",
             "geometry": _east_of_origin(18.0)},
            {"id": 2, "osm_type": "way", "name": "台北101", "tourism": "attraction",
             "geometry": _east_of_origin(60.0)},
            {"id": 3, "name": "台北101", "tourism": "attraction",
             "geometry": _east_of_origin(250.0)},
            {"id": 4, "name": "店", "amenity": "restaurant",
             "geometry": _east_of_origin(30.0)},
        ]
    )

    result = nearest_places(build_places(pois), *ORIGIN)

    assert [p["place_id"] for p in result] == ["way/1", "node/4", "node/3"]


def test_nearest_places_is_empty_when_nothing_is_in_range():
    places = _places_at([(1, 2000.0)])

    assert nearest_places(places, *ORIGIN) == []


def test_admin_areas_survive_a_save_and_load(tmp_path):
    path = tmp_path / "admin_areas.parquet"
    save_admin_areas(_two_district_areas(), path)

    loaded = load_admin_areas(path)

    assert locate(loaded, 121.5645, 25.0340) == ("臺北市", "信義區")
    assert loaded.crs.to_epsg() == 4326


def test_places_survive_a_save_and_load(tmp_path):
    path = tmp_path / "places.parquet"
    save_places(_places_at([(1, 100.0), (2, 200.0)]), path)

    loaded = load_places(path)

    assert [p["place_id"] for p in nearest_places(loaded, *ORIGIN)] == ["node/1", "node/2"]
    assert loaded.crs.to_epsg() == 4326


SUGGEST_CENTER = (121.0, 25.0)


def _suggestion_table(rows):
    """rows: (name, category, lon, lat)."""
    return gpd.GeoDataFrame(
        {
            "place_id": [f"node/{i}" for i in range(len(rows))],
            "name": [r[0] for r in rows],
            "category": [r[1] for r in rows],
            "lon": [r[2] for r in rows],
            "lat": [r[3] for r in rows],
        },
        geometry=[Point(r[2], r[3]) for r in rows],
        crs="EPSG:4326",
    )


def _suggested_names(places, q, viewbox=None):
    result = suggest_places(places, q, *SUGGEST_CENTER, viewbox=viewbox)
    return [p["name"] for p in result]


def test_suggestions_omit_places_outside_taiwan_island():
    places = _suggestion_table(
        [
            ("台北101", "景點", 121.56, 25.03),
            ("台中外海", "景點", 120.35, 24.25),
            ("馬公天后宮", "景點", 119.566, 23.569),
            ("金門", "景點", 118.317, 24.449),
        ]
    )

    assert _suggested_names(places, "") == ["台北101"]
    assert _suggested_names(places, "外海") == []
    assert _suggested_names(places, "馬公") == []


def test_empty_query_with_a_viewbox_returns_attractions_inside_it_nearest_first():
    places = _suggestion_table(
        [
            ("近餐廳", "餐廳", 121.01, 25.0),
            ("遠景點", "景點", 121.15, 25.0),
            ("近景點", "景點", 121.05, 25.0),
            ("框外景點", "景點", 121.50, 25.0),
        ]
    )

    result = suggest_places(
        places, "", *SUGGEST_CENTER, viewbox=(121.0, 24.9, 121.2, 25.1)
    )

    assert [p["name"] for p in result] == ["近景點", "遠景點"]
    assert result[0]["category"] == "景點"
    assert (result[0]["lng"], result[0]["lat"]) == pytest.approx((121.05, 25.0))


def test_empty_query_falls_back_to_nearest_attractions_when_viewbox_is_empty():
    places = _suggestion_table(
        [
            ("近餐廳", "餐廳", 121.01, 25.0),
            ("遠景點", "景點", 121.20, 25.0),
            ("近景點", "景點", 121.05, 25.0),
        ]
    )

    assert _suggested_names(
        places, "", viewbox=(122.0, 24.0, 122.2, 24.2)
    ) == ["近景點", "遠景點"]


def test_prefix_match_outranks_a_closer_substring_match():
    places = _suggestion_table(
        [
            ("小星巴克", "餐廳", 121.21, 25.0),
            ("星巴克信義", "餐廳", 121.28, 25.0),
            ("其他", "景點", 121.201, 25.0),
        ]
    )

    assert _suggested_names(places, "星巴克") == ["星巴克信義", "小星巴克"]


def test_attraction_outranks_other_categories_at_the_same_prefix_state():
    places = _suggestion_table(
        [
            ("星巴克", "餐廳", 121.21, 25.0),
            ("星空", "景點", 121.28, 25.0),
        ]
    )

    assert _suggested_names(places, "星") == ["星空", "星巴克"]


def test_name_matching_is_case_insensitive():
    places = _suggestion_table(
        [
            ("7-Eleven", "便利商店", 121.22, 25.0),
            ("全家", "便利商店", 121.21, 25.0),
        ]
    )

    result = suggest_places(places, "7-eleven", *SUGGEST_CENTER)

    assert [p["name"] for p in result] == ["7-Eleven"]
    assert result[0]["category"] == "便利商店"


def test_query_whitespace_is_normalized():
    places = _suggestion_table(
        [
            ("台北 101", "景點", 121.22, 25.0),
            ("台北101", "景點", 121.21, 25.0),
        ]
    )

    assert _suggested_names(places, "  台北   101\t") == ["台北 101"]


def test_suggestions_stop_at_eight():
    places = _suggestion_table(
        [(f"景點{i}", "景點", 121.50 + 0.01 * i, 25.05) for i in range(10)]
    )

    assert _suggested_names(places, "") == [f"景點{i}" for i in range(8)]


def test_the_same_place_mapped_twice_is_suggested_once():
    # OSM often has a landmark as both a node and a building; same name within 200 m is one place.
    places = _suggestion_table(
        [
                ("台北101", "景點", 121.50, 25.05),
                ("台北101", "景點", 121.5005, 25.05),
                ("台北101", "景點", 121.55, 25.05),
                ("四四南村", "景點", 121.51, 25.05),
        ]
    )

    assert _suggested_names(places, "") == ["台北101", "四四南村", "台北101"]


def test_simplified_input_finds_the_traditional_place():
    places = _suggestion_table(
        [
            ("臺北車站", "景點", 121.22, 25.0),
            ("捷運市政府", "景點", 121.23, 25.0),
            ("國父紀念館", "景點", 121.24, 25.0),
            ("鐘樓", "景點", 121.25, 25.0),
            ("高雄車站", "景點", 121.21, 25.0),
        ]
    )

    assert _suggested_names(places, "台北") == ["臺北車站"]
    assert _suggested_names(places, "地铁") == ["捷運市政府"]
    assert _suggested_names(places, "国父纪念馆") == ["國父紀念館"]
    assert _suggested_names(places, "钟楼") == ["鐘樓"]
    assert _suggested_names(places, "高雄") == ["高雄車站"]


def test_traditional_input_matches_both_tai_spellings():
    places = _suggestion_table(
        [
            ("台北101", "景點", 121.21, 25.0),
            ("臺北車站", "景點", 121.24, 25.0),
            ("捷運台北站", "景點", 121.28, 25.0),
        ]
    )

    both = ["台北101", "臺北車站", "捷運台北站"]
    assert _suggested_names(places, "臺北") == both
    assert _suggested_names(places, "台北") == both
    assert _suggested_names(places, "捷運") == ["捷運台北站"]
    assert _suggested_names(places, "捷运") == ["捷運台北站"]


def test_mainland_place_words_find_the_taiwan_name():
    places = _suggestion_table(
        [
            ("交流道", "景點", 121.21, 25.0),
            ("公車站", "景點", 121.22, 25.0),
            ("計程車招呼站", "景點", 121.23, 25.0),
            ("幸福社區", "景點", 121.24, 25.0),
        ]
    )

    assert _suggested_names(places, "立交桥") == ["交流道"]
    assert _suggested_names(places, "公交车") == ["公車站"]
    assert _suggested_names(places, "出租车") == ["計程車招呼站"]
    assert _suggested_names(places, "小区") == ["幸福社區"]
    assert _suggested_names(places, "社區") == ["幸福社區"]


def test_simplified_prefix_outranks_a_closer_substring():
    places = _suggestion_table(
        [
            ("小臺北", "餐廳", 121.21, 25.0),
            ("臺北車站", "餐廳", 121.28, 25.0),
        ]
    )

    assert _suggested_names(places, "台北") == ["臺北車站", "小臺北"]
