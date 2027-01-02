"""Unit tests for pure room protocol validation and wire-payload builders."""

from __future__ import annotations

import math

from app.room_protocol import (
    FRIEND_COLORS,
    NAME_MAX,
    PASSWORD_MAX,
    RESUME_MAX,
    Member,
    Room,
    clean_chosen_token,
    clean_code,
    clean_location_mode,
    clean_name,
    clean_password,
    clean_password_hash,
    clean_point,
    clean_resume_token,
    clean_travel_mode,
    dedupe_name,
    ensure_host,
    error_payload,
    format_code,
    friends_payload,
    has_point_fields,
    is_allowed_origin,
    password_hash_matches,
    password_hex,
    place_pin,
    public_friend,
    room_reply_payload,
)


def test_format_and_clean_code():
    assert format_code(0) == "0000"
    assert format_code(42) == "0042"
    assert clean_code("0042") == "0042"
    assert clean_code("42") is None
    assert clean_code("abcd") is None
    assert clean_code(42) is None


def test_clean_password_and_hash_matching():
    assert clean_password(None) == ""
    assert clean_password("  ") == ""
    assert clean_password(" secret ") == "secret"
    assert clean_password("x" * (PASSWORD_MAX + 1)) is None
    assert clean_password(123) is None

    assert password_hex("") == ""
    hashed = password_hex("secret")
    assert len(hashed) == 64
    assert clean_password_hash("") == ""
    assert clean_password_hash(hashed) == hashed
    assert clean_password_hash("not-a-hash") is None
    assert clean_password_hash(123) is None

    assert password_hash_matches("", "")
    assert password_hash_matches("", "anything")
    assert password_hash_matches(hashed, "secret")
    assert not password_hash_matches(hashed, "secret ")
    assert not password_hash_matches(hashed, "")


def test_clean_name_and_dedupe_respect_max_length():
    assert clean_name(123, "朋友A") == "朋友A"
    assert clean_name("  小   明  ", "朋友A") == "小 明"
    assert len(clean_name("長" * 30, "朋友A")) == NAME_MAX

    assert dedupe_name("奶龍", set()) == "奶龍"
    assert dedupe_name("奶龍", {"奶龍"}) == "奶龍 2"
    assert dedupe_name("奶龍", {"奶龍", "奶龍 3"}) == "奶龍 2"
    long_name = "超" * NAME_MAX
    deduped = dedupe_name(long_name, {long_name})
    assert len(deduped) <= NAME_MAX
    assert deduped.endswith(" 2")


def test_point_validation_and_placement():
    assert clean_point({"lng": 121.5, "lat": 25.0}) == (121.5, 25.0)
    assert clean_point({"lng": 100.0, "lat": 25.0}) is None
    assert clean_point({"lng": True, "lat": 25.0}) is None
    assert clean_point({"lng": math.nan, "lat": 25.0}) is None
    assert clean_point({"lng": math.inf, "lat": 25.0}) is None
    assert clean_point({"lng": 121.5}) is None
    assert clean_point("nope") is None

    assert has_point_fields({"lng": 121.5}) is True
    assert has_point_fields({"lat": 25.0}) is True
    assert has_point_fields({"name": "小明"}) is False
    assert has_point_fields(None) is False

    p0 = place_pin(121.5, 25.0, 0)
    p1 = place_pin(121.5, 25.0, 1)
    assert p0 == (121.5, 25.0)
    assert p1 != p0


def test_resume_token_and_mode_validators():
    valid = "tab-token-0123456789"
    assert clean_chosen_token(valid) == valid
    assert clean_chosen_token("short") is None
    assert clean_chosen_token("bad token with spaces!") is None
    assert clean_chosen_token(12345) is None

    assert clean_resume_token(valid) == valid
    assert clean_resume_token("short") == "short"
    assert clean_resume_token("") is None
    assert clean_resume_token("a" * (RESUME_MAX + 1)) is None
    assert clean_resume_token(12345) is None
    assert clean_resume_token(None) is None

    assert clean_location_mode(None) == "free"
    assert clean_location_mode("gps") == "gps"
    assert clean_location_mode("invalid") is None
    assert clean_travel_mode(None) == "car"
    assert clean_travel_mode("scooter") == "scooter"
    assert clean_travel_mode("bike") is None


def test_origin_allowlist_and_extra_origins():
    assert is_allowed_origin(None) is True
    assert is_allowed_origin("https://meet.tommypan.com") is True
    assert is_allowed_origin("http://localhost:5173") is True
    assert is_allowed_origin("https://evil.example") is False
    assert is_allowed_origin("https://custom.example", extra_origins="https://custom.example, ") is True


def test_wire_payload_builders_omit_resume_from_public_friends():
    member = Member(
        member_id="f1",
        slot=0,
        name="小明",
        color=FRIEND_COLORS[0],
        lng=121.5,
        lat=25.0,
        placed=True,
        ws=object(),
        resume="secret-resume-token",
    )
    room = Room(code="1234", password_hash="", members={"f1": member})

    pub = public_friend(member)
    assert "resume" not in pub
    assert pub["online"] is True

    fp = friends_payload(room)
    assert fp["op"] == "friends"
    assert fp["host_id"] == "f1"
    assert room.host_id == "f1"
    assert "resume" not in fp["friends"][0]

    reply = room_reply_payload(room, member)
    assert reply["op"] == "room"
    assert reply["code"] == "1234"
    assert reply["self_id"] == "f1"
    assert reply["resume"] == "secret-resume-token"

    assert error_payload("boom") == {"op": "error", "message": "boom"}

    room.members.clear()
    ensure_host(room)
    assert room.host_id == ""
