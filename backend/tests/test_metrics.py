"""Tests for anonymous SQLite funnel metrics and token-gated /api/metrics."""

from __future__ import annotations

import sqlite3
from datetime import date

import pytest
from app.main import app, get_service
from app.metrics import MetricsStore, classify_mode
from app.ratelimit import SlidingWindowLimiter
from fastapi.testclient import TestClient


def test_sqlite_schema_contains_only_anonymous_aggregate_columns(tmp_path) -> None:
    db_path = tmp_path / "metrics.sqlite"
    store = MetricsStore(db_path=db_path, clock=lambda: date(2027, 1, 15))
    try:
        store.record("solve_ok", "car", False)
        store.record("solve_ok", "car", False)
        store.record("shop_select", "mixed", True)
    finally:
        store.close()

    with sqlite3.connect(str(db_path)) as conn:
        cols = [row[1] for row in conn.execute("PRAGMA table_info(funnel_metrics)").fetchall()]
        rows = conn.execute(
            "SELECT day, event, mode, room, count FROM funnel_metrics ORDER BY event"
        ).fetchall()

    assert cols == ["day", "event", "mode", "room", "count"]
    assert rows == [
        ("2027-01-15", "shop_select", "mixed", 1, 1),
        ("2027-01-15", "solve_ok", "car", 0, 2),
    ]


@pytest.mark.parametrize(
    ("event", "mode", "room", "exc_type"),
    [
        ("unknown_event", "car", False, ValueError),
        ("solve_ok", "bicycle", False, ValueError),
        ("solve_ok", "car", 1, TypeError),
        ("solve_ok", "car", "true", TypeError),
    ],
)
def test_record_rejects_invalid_dimensions(tmp_path, event, mode, room, exc_type) -> None:
    store = MetricsStore(db_path=tmp_path / "metrics.sqlite")
    try:
        with pytest.raises(exc_type):
            store.record(event, mode, room)
    finally:
        store.close()


def test_summary_aggregates_7d_and_30d_windows_with_breakdowns(tmp_path) -> None:
    db_path = tmp_path / "metrics.sqlite"
    today = date(2027, 1, 31)
    store = MetricsStore(db_path=db_path, clock=lambda: today)
    try:
        # Inside 7d: 2027-01-25 .. 2027-01-31 (inclusive = 7 days)
        store.record("solve_ok", "car", False, day=date(2027, 1, 31))
        store.record("maps_open", "scooter", True, day=date(2027, 1, 25))
        # Outside 7d, inside 30d: 2027-01-02 .. 2027-01-24
        store.record("shop_select", "mixed", True, day=date(2027, 1, 24))
        store.record("share_copy", "car", False, day=date(2027, 1, 2))
        # Outside 30d: 2027-01-01 (30 days before 2027-01-31)
        store.record("solve_ok", "car", False, day=date(2027, 1, 1))
        # Future day beyond today should also be excluded from rolling window
        store.record("solve_ok", "scooter", True, day=date(2027, 2, 1))

        summary = store.summary()
    finally:
        store.close()

    assert summary["as_of"] == "2027-01-31"

    w7 = summary["window_7d"]
    assert w7["days"] == 7
    assert w7["start_day"] == "2027-01-25"
    assert w7["end_day"] == "2027-01-31"
    assert w7["total"] == 2
    assert w7["by_event"] == {
        "solve_ok": 1,
        "shop_select": 0,
        "maps_open": 1,
        "share_copy": 0,
    }
    assert w7["by_mode"] == {"car": 1, "scooter": 1, "mixed": 0}
    assert w7["by_room"] == {"solo": 1, "room": 1}

    w30 = summary["window_30d"]
    assert w30["days"] == 30
    assert w30["start_day"] == "2027-01-02"
    assert w30["end_day"] == "2027-01-31"
    assert w30["total"] == 4
    assert w30["by_event"] == {
        "solve_ok": 1,
        "shop_select": 1,
        "maps_open": 1,
        "share_copy": 1,
    }
    assert w30["by_mode"] == {"car": 2, "scooter": 1, "mixed": 1}
    assert w30["by_room"] == {"solo": 2, "room": 2}


def test_classify_mode() -> None:
    assert classify_mode(["car", "car"]) == "car"
    assert classify_mode(["scooter", "scooter"]) == "scooter"
    assert classify_mode(["car", "scooter"]) == "mixed"
    assert classify_mode([]) == "car"


def _with_metrics(tmp_path, today: date = date(2027, 1, 31)):
    store = MetricsStore(db_path=tmp_path / "api_metrics.sqlite", clock=lambda: today)
    prev = getattr(app.state, "metrics", None)
    app.state.metrics = store
    return store, prev


def test_get_metrics_returns_404_when_token_unset(tmp_path, monkeypatch) -> None:
    monkeypatch.delenv("TRN_METRICS_TOKEN", raising=False)
    store, prev = _with_metrics(tmp_path)
    try:
        client = TestClient(app)
        assert client.get("/api/metrics").status_code == 404
        assert (
            client.get("/api/metrics", headers={"Authorization": "Bearer anything"}).status_code
            == 404
        )
    finally:
        store.close()
        app.state.metrics = prev


def test_get_metrics_returns_403_when_token_missing_or_mismatched(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("TRN_METRICS_TOKEN", "s3cr3t-token")
    store, prev = _with_metrics(tmp_path)
    try:
        client = TestClient(app)
        assert client.get("/api/metrics").status_code == 403
        assert (
            client.get("/api/metrics", headers={"Authorization": "Bearer wrong"}).status_code == 403
        )
        assert (
            client.get("/api/metrics", headers={"X-Metrics-Token": "wrong"}).status_code == 403
        )
    finally:
        store.close()
        app.state.metrics = prev


def test_post_event_and_get_metrics_with_bearer_and_header_auth(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("TRN_METRICS_TOKEN", "s3cr3t-token")
    store, prev = _with_metrics(tmp_path, today=date(2027, 1, 31))
    prev_limiter = getattr(app.state, "metrics_limiter", None)
    app.state.metrics_limiter = SlidingWindowLimiter(limit=120, window_s=60.0)
    try:
        client = TestClient(app)
        r1 = client.post(
            "/api/metrics/event",
            json={"event": "shop_select", "mode": "mixed", "room": True},
        )
        assert r1.status_code == 204
        r2 = client.post(
            "/api/metrics/event",
            json={"event": "maps_open", "mode": "scooter", "room": False},
        )
        assert r2.status_code == 204

        ok_bearer = client.get(
            "/api/metrics", headers={"Authorization": "Bearer s3cr3t-token"}
        )
        assert ok_bearer.status_code == 200
        body = ok_bearer.json()
        assert body["window_7d"]["total"] == 2
        assert body["window_7d"]["by_event"]["shop_select"] == 1
        assert body["window_7d"]["by_event"]["maps_open"] == 1
        assert body["window_7d"]["by_mode"] == {"car": 0, "scooter": 1, "mixed": 1}
        assert body["window_7d"]["by_room"] == {"solo": 1, "room": 1}
        assert body["window_30d"]["total"] == 2

        ok_header = client.get("/api/metrics", headers={"X-Metrics-Token": "s3cr3t-token"})
        assert ok_header.status_code == 200
        assert ok_header.json() == body
    finally:
        store.close()
        app.state.metrics = prev
        if prev_limiter is not None:
            app.state.metrics_limiter = prev_limiter


@pytest.mark.parametrize(
    "payload",
    [
        {"event": "bad_event", "mode": "car", "room": False},
        {"event": "share_copy", "mode": "train", "room": False},
        {"event": "share_copy", "mode": "car", "room": 1},
        {"event": "share_copy", "mode": "car", "room": "yes"},
        # Extra PII-shaped fields must be rejected cleanly.
        {"event": "share_copy", "mode": "car", "room": False, "ip": "1.2.3.4"},
        {"event": "share_copy", "mode": "car", "room": False, "shop_name": "7-ELEVEN"},
        {"event": "share_copy", "mode": "car", "room": False, "lat": 25.03, "lng": 121.56},
    ],
)
def test_post_event_rejects_invalid_or_pii_payloads(tmp_path, payload) -> None:
    store, prev = _with_metrics(tmp_path)
    prev_limiter = getattr(app.state, "metrics_limiter", None)
    app.state.metrics_limiter = SlidingWindowLimiter(limit=120, window_s=60.0)
    try:
        client = TestClient(app)
        resp = client.post("/api/metrics/event", json=payload)
        assert resp.status_code == 422
        assert store.summary()["window_30d"]["total"] == 0
    finally:
        store.close()
        app.state.metrics = prev
        if prev_limiter is not None:
            app.state.metrics_limiter = prev_limiter


def test_post_event_is_rate_limited(tmp_path) -> None:
    store, prev = _with_metrics(tmp_path)
    prev_limiter = getattr(app.state, "metrics_limiter", None)
    app.state.metrics_limiter = SlidingWindowLimiter(limit=2, window_s=60.0)
    try:
        client = TestClient(app)
        payload = {"event": "share_copy", "mode": "car", "room": False}
        assert client.post("/api/metrics/event", json=payload).status_code == 204
        assert client.post("/api/metrics/event", json=payload).status_code == 204
        blocked = client.post("/api/metrics/event", json=payload)
        assert blocked.status_code == 429
    finally:
        store.close()
        app.state.metrics = prev
        if prev_limiter is not None:
            app.state.metrics_limiter = prev_limiter


def test_meeting_solve_auto_increments_solve_ok_only_on_success(tmp_path) -> None:
    class _FakeService:
        def __init__(self, status: str) -> None:
            self._status = status

        def solve(self, friends, _objective, _categories, client_ip=None):
            if self._status != "ok":
                return {"status": "no_shop", "message": "none"}
            return {
                "status": "ok",
                "run_id": "run-1",
                "objective": "min_sum",
                "region_bbox": [121.0, 25.0, 121.1, 25.1],
                "meeting": {
                    "node_id": 1,
                    "lon": 121.05,
                    "lat": 25.05,
                    "county": None,
                    "district": None,
                    "road": None,
                },
                "total_distance_m": 100.0,
                "max_distance_m": 60.0,
                "tie_note": "",
                "friends": [
                    {
                        "friend_id": f["friend_id"],
                        "name": f["name"],
                        "color": f["color"],
                        "mode": f["mode"],
                        "snapped_lon": f["lng"],
                        "snapped_lat": f["lat"],
                        "snap_distance_m": 1.0,
                        "distance_m": 50.0,
                        "path": [[f["lng"], f["lat"]]],
                        "visited_nodes": 1,
                        "explored_edges": 1,
                        "execution_time_ms": 1.0,
                    }
                    for f in friends
                ],
                "nearby_places": [],
                "shops": [],
                "notes": [],
            }

    store, prev_metrics = _with_metrics(tmp_path)
    prev_solve_limiter = app.state.solve_limiter
    app.state.solve_limiter = SlidingWindowLimiter(limit=20, window_s=60.0)
    req_body = {
        "friends": [
            {
                "friend_id": "a",
                "name": "Alice",
                "lat": 25.03,
                "lng": 121.56,
                "color": "#ff0000",
                "mode": "car",
            },
            {
                "friend_id": "b",
                "name": "Bob",
                "lat": 25.04,
                "lng": 121.55,
                "color": "#00ff00",
                "mode": "scooter",
            },
        ],
        "objective": "min_sum",
    }
    try:
        client = TestClient(app)
        app.dependency_overrides[get_service] = lambda: _FakeService("ok")
        assert client.post("/api/meeting/solve", json=req_body).status_code == 200

        app.dependency_overrides[get_service] = lambda: _FakeService("no_shop")
        assert client.post("/api/meeting/solve", json=req_body).status_code == 200

        w7 = store.summary()["window_7d"]
        assert w7["total"] == 1
        assert w7["by_event"]["solve_ok"] == 1
        assert w7["by_mode"]["mixed"] == 1
        assert w7["by_room"]["solo"] == 1
    finally:
        app.dependency_overrides.pop(get_service, None)
        store.close()
        app.state.metrics = prev_metrics
        app.state.solve_limiter = prev_solve_limiter
