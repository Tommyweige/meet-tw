"""Pure room protocol constants, validation, pin placement, and wire payload builders."""

from __future__ import annotations

import hashlib
import hmac
import math
import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlparse

from app.coverage import MAX_LAT, MAX_LNG, MIN_LAT, MIN_LNG, contains

# Same palette as frontend/src/components/friends.ts. Slot 0 is 朋友A.
FRIEND_COLORS: tuple[str, ...] = (
    "#00C3D0",
    "#6155F5",
    "#FF2D55",
    "#FF8D28",
    "#34C759",
    "#B02FC2",
    "#AC7F5E",
    "#00C0E8",
    "#00C8B3",
    "#0088FF",
    "#2EC4B6",
    "#E63946",
    "#8AC926",
    "#F4A261",
    "#7209B7",
    "#4CC9F0",
    "#F9C74F",
    "#52B788",
    "#577590",
    "#E76F51",
)
LETTERS = "ABCDEFGHIJKLMNOPQRST"
MAX_FRIENDS = 20
LOCATION_MODES = ("free", "gps")
TRAVEL_MODES = frozenset({"car", "scooter"})
NAME_MAX = 20
PASSWORD_MAX = 64
RESUME_MAX = 64
MAX_MESSAGE_CHARS = 4096
DEFAULT_LNG = 121.5654
DEFAULT_LAT = 25.033
# Two pins closer than this (degrees, about 30 m) count as the same spot.
SAME_SPOT_DEG = 0.0003

ALLOWED_ORIGINS = frozenset(
    {
        "https://meet.tommypan.com",
        "https://taiwannetworkroad.tommypan.com",
    }
)
_SHA256_HEX = re.compile(r"^[0-9a-f]{64}$")
# Seat tokens the browser may choose: URL-safe, long enough not to guess.
_TOKEN = re.compile(r"^[A-Za-z0-9_-]{16,64}$")

# About a few hundred metres, so pins that join on the same view do not stack.
_OFFSETS: tuple[tuple[float, float], ...] = (
    (0.0, 0.0),
    (0.008, 0.004),
    (-0.008, 0.004),
    (0.008, -0.004),
    (-0.008, -0.004),
    (0.016, 0.0),
    (-0.016, 0.0),
    (0.0, 0.008),
    (0.0, -0.008),
    (0.016, 0.008),
    (-0.016, 0.008),
    (0.016, -0.008),
    (-0.016, -0.008),
    (0.024, 0.0),
    (-0.024, 0.0),
    (0.0, 0.016),
    (0.0, -0.016),
    (0.024, 0.008),
    (-0.024, 0.008),
    (0.008, 0.016),
)

MSG_ROOMS_FULL = "目前房間已滿，請稍後再試"
MSG_CREATE_LIMIT = "開房太頻繁，請稍後再試"
MSG_TOO_MANY_CONNS = "連線數已達上限，請先關閉其他分頁"
MSG_PASSWORD_LIMIT = "密碼嘗試次數過多，請稍後再試"
MSG_CODE_LIMIT = "查詢房間太頻繁，請稍候再試"
MSG_RATE_LIMIT = "操作太頻繁，請稍候再試"
MSG_HOST_ONLY = "只有房主可以切換模式"
MSG_BAD_MODE = "不支援的位置模式"
MSG_BAD_ORIGIN = "不允許的連線來源"
MSG_BAD = "無法讀取這則訊息"
MSG_TOO_BIG = "訊息太大"
MSG_CODE = "房間代碼要 4 位數字"
MSG_NO_ROOM = "沒有這個房間"
MSG_PASSWORD = "密碼不對"
MSG_PASSWORD_LONG = "密碼太長"
MSG_FULL = "這個房間已經有 20 位朋友"
MSG_IN_ROOM = "你已經在房間裡"
MSG_NEED_ROOM = "請先加入房間"
MSG_OFF_ISLAND = "不在台灣本島，不能選"
MSG_NO_NEW = "現在開不了新房間"


@dataclass
class Member:
    member_id: str
    slot: int
    name: str
    color: str
    lng: float
    lat: float
    placed: bool
    ws: Any
    # Secret. Only the member's own socket ever sees it.
    resume: str = ""
    # When the socket dropped without "leave". None while connected.
    away_since: float | None = None
    travel_mode: str = "car"


@dataclass
class Room:
    code: str
    password_hash: str
    members: dict[str, Member] = field(default_factory=dict)
    by_ws: dict[int, str] = field(default_factory=dict)
    touched: float = 0.0
    host_id: str = ""
    location_mode: str = "free"


def format_code(number: int) -> str:
    return f"{number:04d}"


def clean_password(value: object) -> str | None:
    """Blank (missing or whitespace) means the room is open. None means rejected."""
    if value is None:
        return ""
    if not isinstance(value, str):
        return None
    text = value.strip()
    if len(text) > PASSWORD_MAX:
        return None
    return text


def clean_password_hash(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    if value != "" and not _SHA256_HEX.match(value):
        return None
    return value


def clean_code(value: object) -> str | None:
    if not isinstance(value, str) or len(value) != 4 or not value.isdigit():
        return None
    return value


def clean_name(value: object, fallback: str) -> str:
    if not isinstance(value, str):
        return fallback
    text = " ".join(value.split())
    chars = list(text)
    if len(chars) > NAME_MAX:
        return "".join(chars[:NAME_MAX])
    return text


def dedupe_name(base: str, taken: set[str], max_len: int = NAME_MAX) -> str:
    """Appends the lowest available numeric suffix (2, 3, ...) when `base` is already taken."""
    if base not in taken:
        return base
    n = 2
    while True:
        suffix = f" {n}"
        head = "".join(list(base)[: max(1, max_len - len(suffix))]).rstrip()
        candidate = f"{head}{suffix}"
        if candidate not in taken:
            return candidate
        n += 1


def _number(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return float(value)


def has_point_fields(payload: object) -> bool:
    return isinstance(payload, dict) and ("lng" in payload or "lat" in payload)


def clean_point(payload: object) -> tuple[float, float] | None:
    if not isinstance(payload, dict):
        return None
    lng = _number(payload.get("lng"))
    lat = _number(payload.get("lat"))
    if lng is None or lat is None or not contains(lng, lat):
        return None
    return lng, lat


def place_pin(lng: float, lat: float, slot: int) -> tuple[float, float]:
    """Nudge a shared starting point so two friends are not on the same pixel."""
    dlng, dlat = _OFFSETS[slot]
    lng = min(MAX_LNG, max(MIN_LNG, lng + dlng))
    lat = min(MAX_LAT, max(MIN_LAT, lat + dlat))
    return lng, lat


def clean_chosen_token(value: object) -> str | None:
    """A seat token the browser picked, or None to let the server pick one."""
    if isinstance(value, str) and _TOKEN.match(value):
        return value
    return None


def clean_resume_token(value: object) -> str | None:
    """A stored or presented resume token, or None when invalid."""
    if isinstance(value, str) and 0 < len(value) <= RESUME_MAX:
        return value
    return None


def password_hex(password: str) -> str:
    return "" if password == "" else hashlib.sha256(password.encode("utf-8")).hexdigest()


def password_hash_matches(stored_hash: str, given: str) -> bool:
    if stored_hash == "":
        return True
    return hmac.compare_digest(stored_hash, password_hex(given))


def clean_travel_mode(value: object) -> str | None:
    if value is None:
        return "car"
    if isinstance(value, str) and value in TRAVEL_MODES:
        return value
    return None


def clean_location_mode(value: object) -> str | None:
    if value is None:
        return "free"
    if isinstance(value, str) and value in LOCATION_MODES:
        return value
    return None


def is_allowed_origin(origin: str | None, extra_origins: str = "") -> bool:
    if not origin:
        return True
    allowed = ALLOWED_ORIGINS | {item.strip() for item in extra_origins.split(",") if item.strip()}
    if origin in allowed:
        return True
    try:
        parsed = urlparse(origin)
    except ValueError:
        return False
    return parsed.scheme in {"http", "https"} and parsed.hostname in {"localhost", "127.0.0.1"}


def ensure_host(room: Room) -> None:
    if room.host_id and room.host_id in room.members:
        return
    if not room.members:
        room.host_id = ""
        return
    room.host_id = min(room.members.values(), key=lambda m: (m.slot, m.member_id)).member_id


def public_friend(member: Member) -> dict[str, Any]:
    return {
        "id": member.member_id,
        "slot": member.slot,
        "name": member.name,
        "color": member.color,
        "lng": member.lng,
        "lat": member.lat,
        "placed": member.placed,
        # False while the seat waits for its browser to come back.
        "online": member.away_since is None,
        "mode": member.travel_mode,
    }


def public_friends(room: Room) -> list[dict[str, Any]]:
    members = sorted(room.members.values(), key=lambda member: (member.slot, member.member_id))
    return [public_friend(member) for member in members]


def friends_payload(room: Room) -> dict[str, Any]:
    ensure_host(room)
    return {
        "op": "friends",
        "friends": public_friends(room),
        "host_id": room.host_id,
        "location_mode": room.location_mode,
    }


def room_reply_payload(room: Room, member: Member) -> dict[str, Any]:
    ensure_host(room)
    return {
        "op": "room",
        "code": room.code,
        "self_id": member.member_id,
        "resume": member.resume,
        "friends": public_friends(room),
        "host_id": room.host_id,
        "location_mode": room.location_mode,
    }


def error_payload(message: str) -> dict[str, str]:
    return {"op": "error", "message": message}
