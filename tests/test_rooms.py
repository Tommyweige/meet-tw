"""Map rooms: a 4-digit code, optional password, and one pin per connection."""

import asyncio

from app.rooms import (
    MAX_CONNECTIONS_PER_IP,
    MSG_BAD,
    MSG_CODE,
    MSG_FULL,
    MSG_IN_ROOM,
    MSG_NEED_ROOM,
    MSG_NO_ROOM,
    MSG_OFF_ISLAND,
    MSG_PASSWORD,
    MSG_TOO_BIG,
    RoomHub,
    app,
    format_code,
    password_hash_matches,
    password_hex,
)
from fastapi.testclient import TestClient


def run(coro):
    return asyncio.run(coro)


class FakeWS:
    def __init__(self) -> None:
        self.sent: list[dict] = []

    async def send_json(self, data: dict) -> None:
        self.sent.append(data)


def _create(hub: RoomHub, ws: FakeWS, **extra) -> dict:
    payload = {"op": "create", "name": "小明", "lng": 121.5, "lat": 25.0, "password": ""}
    payload.update(extra)
    run(hub.handle(ws, payload))
    return ws.sent[-1]


def test_format_code_is_four_digits():
    assert format_code(0) == "0000"
    assert format_code(42) == "0042"
    assert format_code(9999) == "9999"


def test_blank_password_is_open_and_a_set_password_must_match():
    assert password_hash_matches("", "")
    assert password_hash_matches("", "anything")
    hashed = password_hex("secret")
    assert password_hash_matches(hashed, "secret")
    assert not password_hash_matches(hashed, "secret ")
    assert not password_hash_matches(hashed, "")


def test_create_returns_a_four_digit_code_and_one_friend():
    hub = RoomHub()
    opened = _create(hub, FakeWS())
    assert opened["op"] == "room"
    assert len(opened["code"]) == 4 and opened["code"].isdigit()
    assert opened["friends"][0]["id"] == opened["self_id"]
    assert opened["friends"][0]["name"] == "小明"
    assert opened["friends"][0]["color"] == "#00C3D0"


def test_blank_password_room_can_be_joined_without_a_password():
    hub = RoomHub()
    host = FakeWS()
    opened = _create(hub, host, password="   ")
    guest = FakeWS()
    run(hub.handle(guest, {"op": "join", "code": opened["code"], "name": "小華", "lng": 121.5, "lat": 25.0}))
    joined = guest.sent[-1]
    assert joined["op"] == "room"
    assert len(joined["friends"]) == 2
    assert host.sent[-1]["op"] == "friends"
    assert {friend["name"] for friend in host.sent[-1]["friends"]} == {"小明", "小華"}


def test_password_room_rejects_a_wrong_password_and_accepts_the_right_one():
    hub = RoomHub()
    opened = _create(hub, FakeWS(), password="secret")
    wrong = FakeWS()
    run(
        hub.handle(
            wrong,
            {"op": "join", "code": opened["code"], "password": "nope", "name": "小華", "lng": 121.5, "lat": 25.0},
        )
    )
    assert wrong.sent[-1] == {"op": "error", "message": MSG_PASSWORD}
    blank = FakeWS()
    run(hub.handle(blank, {"op": "join", "code": opened["code"], "password": "", "name": "小華", "lng": 121.5, "lat": 25.0}))
    assert blank.sent[-1]["message"] == MSG_PASSWORD
    right = FakeWS()
    run(
        hub.handle(
            right,
            {"op": "join", "code": opened["code"], "password": "secret", "name": "小華", "lng": 121.5, "lat": 25.0},
        )
    )
    assert right.sent[-1]["op"] == "room"


def test_join_unknown_or_malformed_code():
    hub = RoomHub()
    guest = FakeWS()
    run(hub.handle(guest, {"op": "join", "code": "12", "name": "小華", "lng": 121.5, "lat": 25.0}))
    assert guest.sent[-1]["message"] == MSG_CODE
    run(hub.handle(guest, {"op": "join", "code": "0000", "name": "小華", "lng": 121.5, "lat": 25.0}))
    assert guest.sent[-1]["message"] == MSG_NO_ROOM


def test_join_without_coordinates_then_move_propagates():
    hub = RoomHub()
    host = FakeWS()
    opened = _create(hub, host)
    guest = FakeWS()
    run(hub.handle(guest, {"op": "join", "code": opened["code"], "name": "小華", "password": ""}))
    guest_id = guest.sent[-1]["self_id"]
    assert guest.sent[-1]["friends"][1]["placed"] is False
    run(hub.handle(guest, {"op": "move", "lng": 121.52, "lat": 25.04}))
    by_id = {friend["id"]: friend for friend in host.sent[-1]["friends"]}
    assert by_id[guest_id]["lng"] == 121.52
    assert by_id[guest_id]["lat"] == 25.04
    assert by_id[guest_id]["placed"] is True


def test_join_with_coordinates_starts_placed():
    hub = RoomHub()
    opened = _create(hub, FakeWS())
    guest = FakeWS()
    run(
        hub.handle(
            guest,
            {"op": "join", "code": opened["code"], "name": "小華", "password": "", "lng": 121.48, "lat": 25.01},
        )
    )
    joined = guest.sent[-1]
    assert joined["friends"][1]["placed"] is True
    assert abs(joined["friends"][1]["lng"] - 121.48) < 0.02


def test_a_connection_moves_only_its_own_pin():
    hub = RoomHub()
    host = FakeWS()
    opened = _create(hub, host)
    guest = FakeWS()
    run(hub.handle(guest, {"op": "join", "code": opened["code"], "name": "小華", "lng": 121.5, "lat": 25.0}))
    joined = guest.sent[-1]
    host_id = opened["self_id"]
    guest_id = joined["self_id"]
    host_lng = opened["friends"][0]["lng"]
    run(hub.handle(guest, {"op": "move", "id": host_id, "lng": 121.2, "lat": 24.9}))
    seen = host.sent[-1]
    assert seen["op"] == "friends"
    by_id = {friend["id"]: friend for friend in seen["friends"]}
    assert by_id[host_id]["lng"] == host_lng
    assert by_id[guest_id]["lng"] == 121.2
    assert by_id[guest_id]["lat"] == 24.9
    # The mover is not echoed their own update.
    assert guest.sent[-1]["op"] == "room"


def test_move_before_joining_and_off_the_island_are_rejected():
    hub = RoomHub()
    ws = FakeWS()
    run(hub.handle(ws, {"op": "move", "lng": 121.5, "lat": 25.0}))
    assert ws.sent[-1]["message"] == MSG_NEED_ROOM
    _create(hub, ws)
    run(hub.handle(ws, {"op": "move", "lng": 100.0, "lat": 25.0}))
    assert ws.sent[-1]["message"] == MSG_OFF_ISLAND


def test_room_holds_at_most_twenty_friends():
    hub = RoomHub()
    opened = _create(hub, FakeWS(), name="")
    assert opened["friends"][0]["name"] == "朋友A"
    for index in range(19):
        guest = FakeWS()
        run(
            hub.handle(
                guest,
                {"op": "join", "code": opened["code"], "name": f"朋友{index}", "lng": 121.5, "lat": 25.0},
            )
        )
        assert guest.sent[-1]["op"] == "room"
    extra = FakeWS()
    run(hub.handle(extra, {"op": "join", "code": opened["code"], "name": "第21位", "lng": 121.5, "lat": 25.0}))
    assert extra.sent[-1]["message"] == MSG_FULL


def test_pins_that_join_on_the_same_point_do_not_stack():
    hub = RoomHub()
    opened = _create(hub, FakeWS())
    guest = FakeWS()
    run(hub.handle(guest, {"op": "join", "code": opened["code"], "name": "小華", "lng": 121.5, "lat": 25.0}))
    friends = guest.sent[-1]["friends"]
    assert (friends[0]["lng"], friends[0]["lat"]) != (friends[1]["lng"], friends[1]["lat"])


def test_leave_and_disconnect_remove_only_that_friend():
    hub = RoomHub()
    host = FakeWS()
    opened = _create(hub, host)
    guest = FakeWS()
    run(hub.handle(guest, {"op": "join", "code": opened["code"], "name": "小華", "lng": 121.5, "lat": 25.0}))
    run(hub.handle(guest, {"op": "leave"}))
    assert guest.sent[-1] == {"op": "left"}
    assert [friend["name"] for friend in host.sent[-1]["friends"]] == ["小明"]
    run(hub.handle(host, {"op": "leave"}))
    assert opened["code"] not in hub.rooms


def test_dropped_socket_keeps_its_seat_until_the_grace_period_ends():
    clock = {"t": 0.0}
    hub = RoomHub(now=lambda: clock["t"], grace_s=60)
    host = FakeWS()
    opened = _create(hub, host)
    guest = FakeWS()
    run(hub.handle(guest, {"op": "join", "code": opened["code"], "name": "小華", "lng": 121.5, "lat": 25.0}))
    run(hub.disconnect(host))
    assert opened["code"] in hub.rooms
    clock["t"] = 59
    run(hub.reap())
    assert len(hub.rooms[opened["code"]].members) == 2
    clock["t"] = 61
    run(hub.reap())
    assert [friend["name"] for friend in guest.sent[-1]["friends"]] == ["小華"]
    run(hub.disconnect(guest))
    clock["t"] = 200
    run(hub.reap())
    assert opened["code"] not in hub.rooms


def test_resume_token_takes_back_the_same_seat():
    clock = {"t": 0.0}
    hub = RoomHub(now=lambda: clock["t"])
    host = FakeWS()
    opened = _create(hub, host, password="pw")
    assert isinstance(opened["resume"], str) and len(opened["resume"]) >= 16
    guest = FakeWS()
    run(hub.handle(guest, {"op": "join", "code": opened["code"], "name": "小華", "password": "pw"}))
    assert "resume" not in host.sent[-1]
    assert all("resume" not in friend for friend in host.sent[-1]["friends"])
    run(hub.disconnect(host))
    clock["t"] = 5
    again = FakeWS()
    run(
        hub.handle(
            again,
            {"op": "join", "code": opened["code"], "password": "pw", "resume": opened["resume"], "lng": 121.6, "lat": 25.05},
        )
    )
    back = again.sent[-1]
    assert back["op"] == "room"
    assert back["self_id"] == opened["self_id"]
    assert back["resume"] == opened["resume"]
    assert len(back["friends"]) == 2
    me = next(friend for friend in back["friends"] if friend["id"] == opened["self_id"])
    assert (me["slot"], me["name"], me["lng"], me["lat"]) == (0, "小明", 121.6, 25.05)
    # The resumed socket moves the same pin, and the old one is no longer bound.
    run(hub.handle(again, {"op": "move", "lng": 121.7, "lat": 25.1}))
    assert guest.sent[-1]["friends"][0]["lng"] == 121.7
    clock["t"] = 500
    run(hub.reap())
    assert len(hub.rooms[opened["code"]].members) == 2


def test_resume_before_the_server_noticed_the_drop_does_not_add_a_friend():
    hub = RoomHub()
    host = FakeWS()
    opened = _create(hub, host)
    again = FakeWS()
    run(hub.handle(again, {"op": "join", "code": opened["code"], "resume": opened["resume"]}))
    assert again.sent[-1]["self_id"] == opened["self_id"]
    # The stale socket's late disconnect must not free the resumed seat.
    run(hub.disconnect(host))
    assert len(hub.rooms[opened["code"]].members) == 1
    assert hub.rooms[opened["code"]].members[opened["self_id"]].away_since is None


def test_wrong_resume_token_is_a_normal_join_and_password_still_applies():
    hub = RoomHub()
    host = FakeWS()
    opened = _create(hub, host, password="pw")
    thief = FakeWS()
    run(hub.handle(thief, {"op": "join", "code": opened["code"], "resume": opened["resume"], "password": "nope"}))
    assert thief.sent[-1]["message"] == MSG_PASSWORD
    other = FakeWS()
    run(hub.handle(other, {"op": "join", "code": opened["code"], "resume": "guess", "password": "pw"}))
    assert other.sent[-1]["self_id"] != opened["self_id"]
    assert len(other.sent[-1]["friends"]) == 2


def test_resume_into_a_full_room_still_works():
    hub = RoomHub()
    host = FakeWS()
    opened = _create(hub, host)
    for _ in range(19):
        run(hub.handle(FakeWS(), {"op": "join", "code": opened["code"]}))
    run(hub.disconnect(host))
    again = FakeWS()
    run(hub.handle(again, {"op": "join", "code": opened["code"], "resume": opened["resume"]}))
    assert again.sent[-1]["op"] == "room"
    assert len(again.sent[-1]["friends"]) == 20


def test_second_create_on_the_same_connection_is_rejected():
    hub = RoomHub()
    ws = FakeWS()
    _create(hub, ws)
    run(hub.handle(ws, {"op": "create", "name": "小明", "lng": 121.5, "lat": 25.0}))
    assert ws.sent[-1]["message"] == MSG_IN_ROOM


def test_expired_room_code_can_be_reused():
    clock = {"t": 0.0}
    hub = RoomHub(now=lambda: clock["t"], ttl_s=10)
    opened = _create(hub, FakeWS())
    clock["t"] = 11
    guest = FakeWS()
    run(hub.handle(guest, {"op": "join", "code": opened["code"], "name": "小華", "lng": 121.5, "lat": 25.0}))
    assert guest.sent[-1]["message"] == MSG_NO_ROOM
    assert opened["code"] not in hub.rooms


def test_malformed_message():
    hub = RoomHub()
    ws = FakeWS()
    run(hub.handle(ws, ["nope"]))
    assert ws.sent[-1]["message"] == MSG_BAD
    run(hub.handle(ws, {"op": "dance"}))
    assert ws.sent[-1]["message"] == MSG_BAD


def test_two_browsers_share_a_move_over_the_socket():
    with TestClient(app) as client:
        health = client.get("/rooms/health")
        assert health.status_code == 200
        assert health.json() == {"ok": True}
        with client.websocket_connect("/rooms/ws") as host, client.websocket_connect("/rooms/ws") as guest:
            host.send_json({"op": "create", "password": "", "name": "小明", "lng": 121.5, "lat": 25.0})
            created = host.receive_json()
            guest.send_json({"op": "join", "code": created["code"], "password": "", "name": "小華", "lng": 121.51, "lat": 25.01})
            joined = guest.receive_json()
            arrived = host.receive_json()
            assert arrived["op"] == "friends"
            assert len(arrived["friends"]) == 2
            guest.send_json({"op": "move", "lng": 121.4, "lat": 24.95})
            moved = host.receive_json()
            by_id = {friend["id"]: friend for friend in moved["friends"]}
            assert by_id[joined["self_id"]]["lng"] == 121.4
            assert by_id[created["self_id"]]["lng"] == created["friends"][0]["lng"]


def test_oversized_and_invalid_text_are_rejected_on_the_socket():
    with TestClient(app) as client, client.websocket_connect("/rooms/ws") as ws:
        ws.send_text("x" * 5000)
        assert ws.receive_json()["message"] == MSG_TOO_BIG
        ws.send_text("not-json")
        assert ws.receive_json()["message"] == MSG_BAD


def test_socket_reconnect_with_resume_keeps_one_friend():
    with TestClient(app) as client:
        with client.websocket_connect("/rooms/ws") as host:
            host.send_json({"op": "create", "name": "小明", "lng": 121.5, "lat": 25.0})
            opened = host.receive_json()
        with client.websocket_connect("/rooms/ws") as again:
            again.send_json({"op": "join", "code": opened["code"], "resume": opened["resume"]})
            back = again.receive_json()
            assert back["self_id"] == opened["self_id"]
            assert [friend["name"] for friend in back["friends"]] == ["小明"]


def test_racing_rejoins_with_the_browser_token_share_one_seat():
    """A busy tab fires two rejoins late after its seat expired: one friend, not two."""
    clock = {"t": 0.0}
    hub = RoomHub(now=lambda: clock["t"], grace_s=60)
    host = FakeWS()
    opened = _create(hub, host)
    guest = FakeWS()
    token = "tab-token-0123456789abcdef"
    run(hub.handle(guest, {"op": "join", "code": opened["code"], "name": "Kevin", "resume": token, "lng": 121.517, "lat": 25.047}))
    first = guest.sent[-1]
    assert first["resume"] == token
    run(hub.disconnect(guest))
    clock["t"] = 120
    run(hub.reap())
    a, b = FakeWS(), FakeWS()
    hello = {"op": "join", "code": opened["code"], "name": "Kevin", "resume": token, "lng": 121.517, "lat": 25.047}
    run(hub.handle(a, dict(hello)))
    run(hub.handle(b, dict(hello)))
    assert a.sent[-1]["self_id"] == b.sent[-1]["self_id"]
    names = [friend["name"] for friend in b.sent[-1]["friends"]]
    assert names.count("Kevin") == 1 and len(names) == 2
    me = next(friend for friend in b.sent[-1]["friends"] if friend["id"] == b.sent[-1]["self_id"])
    # Its own last spot, not nudged away.
    assert (me["lng"], me["lat"]) == (121.517, 25.047)


def test_create_keeps_the_browser_token_and_a_bad_token_is_replaced():
    hub = RoomHub()
    opened = _create(hub, FakeWS(), resume="my-own-token-abcdef123456")
    assert opened["resume"] == "my-own-token-abcdef123456"
    other = _create(hub, FakeWS(), resume="short")
    assert other["resume"] != "short" and len(other["resume"]) >= 16


def test_away_seat_is_shown_offline_and_back_online_on_resume():
    hub = RoomHub()
    host = FakeWS()
    opened = _create(hub, host)
    guest = FakeWS()
    run(hub.handle(guest, {"op": "join", "code": opened["code"], "name": "小華"}))
    assert all(friend["online"] for friend in guest.sent[-1]["friends"])
    run(hub.disconnect(host))
    host_row = next(friend for friend in guest.sent[-1]["friends"] if friend["id"] == opened["self_id"])
    assert host_row["online"] is False
    run(hub.handle(FakeWS(), {"op": "join", "code": opened["code"], "resume": opened["resume"]}))
    host_row = next(friend for friend in guest.sent[-1]["friends"] if friend["id"] == opened["self_id"])
    assert host_row["online"] is True


def test_ping_answers_pong():
    hub = RoomHub()
    ws = FakeWS()
    run(hub.handle(ws, {"op": "ping"}))
    assert ws.sent[-1] == {"op": "pong", "in_room": False}
    _create(hub, ws)
    run(hub.handle(ws, {"op": "ping"}))
    assert ws.sent[-1] == {"op": "pong", "in_room": True}


def test_snapshot_round_trip_keeps_seats_for_their_browsers():
    clock = {"t": 1000.0}
    hub = RoomHub(now=lambda: clock["t"])
    host = FakeWS()
    opened = _create(hub, host, password="pw")
    run(hub.handle(host, {"op": "rename", "name": "小安"}))
    data = hub.snapshot()
    later = RoomHub(now=lambda: 5.0)
    later.restore(data)
    room = later.rooms[opened["code"]]
    seat = room.members[opened["self_id"]]
    assert seat.name == "小安" and seat.ws is None and seat.away_since is not None
    back = FakeWS()
    run(later.handle(back, {"op": "join", "code": opened["code"], "password": "pw", "resume": opened["resume"]}))
    assert back.sent[-1]["self_id"] == opened["self_id"]
    later.restore({"version": 1, "rooms": [{"code": "x"}]})
    later.restore("garbage")


def test_state_file_survives_a_restart(tmp_path, monkeypatch):
    path = tmp_path / "rooms.json"
    monkeypatch.setenv("TRN_ROOMS_STATE", str(path))
    with TestClient(app) as client, client.websocket_connect("/rooms/ws") as ws:
        ws.send_json({"op": "create", "name": "小安", "resume": "restart-token-0123456789"})
        opened = ws.receive_json()
    assert path.exists()
    with TestClient(app) as client, client.websocket_connect("/rooms/ws") as ws:
        ws.send_json({"op": "join", "code": opened["code"], "resume": "restart-token-0123456789"})
        back = ws.receive_json()
    assert back["self_id"] == opened["self_id"]
    assert back["friends"][0]["name"] == "小安"


def test_duplicate_names_get_numeric_suffix_on_join_and_reuse_freed_number():
    hub = RoomHub()
    host = FakeWS()
    opened = _create(hub, host, name="奶龍")
    g2, g3, g4 = FakeWS(), FakeWS(), FakeWS()
    run(hub.handle(g2, {"op": "join", "code": opened["code"], "name": "奶龍"}))
    run(hub.handle(g3, {"op": "join", "code": opened["code"], "name": "奶龍"}))
    assert [f["name"] for f in g3.sent[-1]["friends"]] == ["奶龍", "奶龍 2", "奶龍 3"]

    run(hub.handle(g2, {"op": "leave"}))
    run(hub.handle(g4, {"op": "join", "code": opened["code"], "name": "奶龍"}))
    names = [f["name"] for f in g4.sent[-1]["friends"]]
    assert set(names) == {"奶龍", "奶龍 2", "奶龍 3"}


def test_rename_to_duplicate_name_dedupes_and_notifies_sender():
    hub = RoomHub()
    host = FakeWS()
    opened = _create(hub, host, name="奶龍")
    guest = FakeWS()
    run(hub.handle(guest, {"op": "join", "code": opened["code"], "name": "牛來"}))
    guest_id = guest.sent[-1]["self_id"]
    run(hub.handle(guest, {"op": "rename", "name": "奶龍"}))
    assert guest.sent[-1]["op"] == "friends"
    by_id = {f["id"]: f["name"] for f in guest.sent[-1]["friends"]}
    assert by_id[opened["self_id"]] == "奶龍"
    assert by_id[guest_id] == "奶龍 2"
    # Renaming to the same name keeps it intact.
    run(hub.handle(host, {"op": "rename", "name": "奶龍"}))
    assert hub.rooms[opened["code"]].members[opened["self_id"]].name == "奶龍"


def test_duplicate_long_name_respects_max_length():
    hub = RoomHub()
    long_name = "超級無敵宇宙霹靂大奶龍王一二三四五六七八"
    host = FakeWS()
    opened = _create(hub, host, name=long_name)
    guest = FakeWS()
    run(hub.handle(guest, {"op": "join", "code": opened["code"], "name": long_name}))
    names = [f["name"] for f in guest.sent[-1]["friends"]]
    assert len(names[0]) == 20
    assert len(names[1]) <= 20
    assert names[1].endswith(" 2")
    assert names[0] != names[1]


def test_password_bruteforce_blocks_even_correct_password_while_limited():
    from app.rooms import MAX_BAD_PASSWORD_TRIES, MSG_PASSWORD_LIMIT

    hub = RoomHub()
    opened = _create(hub, FakeWS(), password="secret")
    attacker = FakeWS()
    for _ in range(MAX_BAD_PASSWORD_TRIES):
        run(hub.handle(attacker, {"op": "join", "code": opened["code"], "password": "wrong"}))
    # Even the correct password is blocked while rate-limited!
    run(hub.handle(attacker, {"op": "join", "code": opened["code"], "password": "secret"}))
    assert attacker.sent[-1] == {"op": "error", "message": MSG_PASSWORD_LIMIT}


def test_snapshot_stores_password_hash_not_plaintext():
    hub = RoomHub()
    opened = _create(hub, FakeWS(), password="super-secret-password")
    snap = hub.snapshot()
    saved = snap["rooms"][0]
    assert "password" not in saved
    assert saved["password_hash"] != "super-secret-password"
    assert len(saved["password_hash"]) == 64
    # Legacy plaintext snapshot is still accepted on restore.
    legacy = RoomHub()
    legacy.restore(
        {
            "version": 1,
            "rooms": [
                {
                    "code": opened["code"],
                    "password": "legacy-pw",
                    "idle_s": 0,
                    "members": saved["members"],
                }
            ],
        }
    )
    guest = FakeWS()
    run(legacy.handle(guest, {"op": "join", "code": opened["code"], "password": "legacy-pw"}))
    assert guest.sent[-1]["op"] == "room"


def test_unknown_room_code_probing_is_rate_limited():
    from app.rooms import MAX_BAD_CODE_TRIES, MSG_CODE_LIMIT

    hub = RoomHub()
    probe = FakeWS()
    for _ in range(MAX_BAD_CODE_TRIES):
        run(hub.handle(probe, {"op": "join", "code": "9999"}))
    run(hub.handle(probe, {"op": "join", "code": "9998"}))
    assert probe.sent[-1] == {"op": "error", "message": MSG_CODE_LIMIT}


def test_websocket_rejects_disallowed_origin():
    import pytest
    from starlette.websockets import WebSocketDisconnect

    with (
        TestClient(app) as client,
        pytest.raises(WebSocketDisconnect),
        client.websocket_connect("/rooms/ws", headers={"origin": "https://evil.example"}),
    ):
        pass


def test_create_and_join_reject_off_island_and_partial_coordinates():
    hub = RoomHub()
    host = FakeWS()
    run(hub.handle(host, {"op": "create", "name": "小明", "lng": 100.0, "lat": 25.0}))
    assert host.sent[-1] == {"op": "error", "message": MSG_OFF_ISLAND}
    run(hub.handle(host, {"op": "create", "name": "小明", "lat": 25.0}))
    assert host.sent[-1] == {"op": "error", "message": MSG_OFF_ISLAND}

    opened = _create(hub, host)
    guest = FakeWS()
    run(hub.handle(guest, {"op": "join", "code": opened["code"], "name": "小華", "lng": 100.0, "lat": 25.0}))
    assert guest.sent[-1] == {"op": "error", "message": MSG_OFF_ISLAND}
    run(hub.handle(guest, {"op": "join", "code": opened["code"], "name": "小華", "lat": 25.0}))
    assert guest.sent[-1] == {"op": "error", "message": MSG_OFF_ISLAND}
    assert len(hub.rooms[opened["code"]].members) == 1


def test_restore_rejects_invalid_resume_tokens_and_off_island_coordinates():
    hub = RoomHub()
    hub.restore(
        {
            "version": 1,
            "rooms": [
                {
                    "code": "1234",
                    "password_hash": "",
                    "idle_s": 0,
                    "members": [
                        {
                            "id": "bad_resume_type",
                            "slot": 0,
                            "name": "A",
                            "lng": 121.5,
                            "lat": 25.0,
                            "placed": True,
                            "resume": 123456,
                            "away_s": 0,
                        },
                        {
                            "id": "bad_resume_len",
                            "slot": 1,
                            "name": "B",
                            "lng": 121.5,
                            "lat": 25.0,
                            "placed": True,
                            "resume": "x" * 65,
                            "away_s": 0,
                        },
                        {
                            "id": "off_island",
                            "slot": 2,
                            "name": "C",
                            "lng": 100.0,
                            "lat": 25.0,
                            "placed": True,
                            "resume": "valid-resume-token-0123",
                            "away_s": 0,
                        },
                        {
                            "id": "good",
                            "slot": 3,
                            "name": "D",
                            "lng": 121.5,
                            "lat": 25.0,
                            "placed": True,
                            "resume": "valid-resume-token-good",
                            "away_s": 0,
                        },
                    ],
                }
            ],
        }
    )
    assert list(hub.rooms["1234"].members) == ["good"]


def test_open_and_close_connection_enforce_per_ip_limit():
    hub = RoomHub()
    sockets = [FakeWS() for _ in range(MAX_CONNECTIONS_PER_IP)]
    for ws in sockets:
        assert hub.open_connection("203.0.113.1", ws) is True
    extra = FakeWS()
    assert hub.open_connection("203.0.113.1", extra) is False

    hub.close_connection(sockets[0])
    # Closing twice is a safe no-op and must not free another socket's slot.
    hub.close_connection(sockets[0])
    assert hub.open_connection("203.0.113.1", extra) is True
    another = FakeWS()
    assert hub.open_connection("203.0.113.1", another) is False
