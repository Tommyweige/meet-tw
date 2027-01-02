"""In-memory map rooms. Friends run this next to the road backend.

Start::

    python -m uvicorn app.rooms:app --app-dir backend --port 8001

Rooms live in this process. There is no account and no cloud store. When
``TRN_ROOMS_STATE`` names a file, rooms are written there on shutdown and
read back on start, so a restart or deploy does not end everyone's room.
A dropped socket keeps its seat for ``RESUME_GRACE_S`` seconds. Joining
again with the secret ``resume`` token takes the same seat back, so a
reconnect or a page refresh is not a new friend. The browser picks that
token itself before its first join, so two rejoins racing each other (a
busy tab firing its retries late) still land on one seat.
A blank password means anyone with the 4-digit code can join. Each
connection can move only its own friend pin. The road network and the
meeting-point search stay on the existing backend (port 8000).
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import json
import logging
import os
import secrets
import time
from collections.abc import Callable
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, WebSocket
from starlette.websockets import WebSocketDisconnect

from app.ratelimit import SlidingWindowLimiter, client_ip
from app.room_protocol import (
    DEFAULT_LAT,
    DEFAULT_LNG,
    FRIEND_COLORS,
    LETTERS,
    LOCATION_MODES,
    MAX_FRIENDS,
    MAX_MESSAGE_CHARS,
    MSG_BAD,
    MSG_BAD_MODE,
    MSG_BAD_ORIGIN,
    MSG_CODE,
    MSG_CODE_LIMIT,
    MSG_CREATE_LIMIT,
    MSG_FULL,
    MSG_HOST_ONLY,
    MSG_IN_ROOM,
    MSG_NEED_ROOM,
    MSG_NO_NEW,
    MSG_NO_ROOM,
    MSG_OFF_ISLAND,
    MSG_PASSWORD,
    MSG_PASSWORD_LIMIT,
    MSG_PASSWORD_LONG,
    MSG_RATE_LIMIT,
    MSG_ROOMS_FULL,
    MSG_TOO_BIG,
    MSG_TOO_MANY_CONNS,
    NAME_MAX,
    PASSWORD_MAX,
    SAME_SPOT_DEG,
    TRAVEL_MODES,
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
    public_friends,
    room_reply_payload,
)

__all__ = [
    "BAD_CODE_WINDOW_S",
    "BAD_PASSWORD_WINDOW_S",
    "FRIEND_COLORS",
    "LETTERS",
    "LOCATION_MODES",
    "MAX_BAD_CODE_TRIES",
    "MAX_BAD_PASSWORD_TRIES",
    "MAX_CONNECTIONS_PER_IP",
    "MAX_FRIENDS",
    "MAX_MESSAGE_CHARS",
    "MAX_ROOMS",
    "MAX_ROOM_CREATES_PER_IP",
    "MAX_WS_MSGS_PER_S",
    "MSG_BAD",
    "MSG_BAD_MODE",
    "MSG_BAD_ORIGIN",
    "MSG_CODE",
    "MSG_CODE_LIMIT",
    "MSG_CREATE_LIMIT",
    "MSG_FULL",
    "MSG_HOST_ONLY",
    "MSG_IN_ROOM",
    "MSG_NEED_ROOM",
    "MSG_NO_NEW",
    "MSG_NO_ROOM",
    "MSG_OFF_ISLAND",
    "MSG_PASSWORD",
    "MSG_PASSWORD_LIMIT",
    "MSG_PASSWORD_LONG",
    "MSG_RATE_LIMIT",
    "MSG_ROOMS_FULL",
    "MSG_TOO_BIG",
    "MSG_TOO_MANY_CONNS",
    "NAME_MAX",
    "PASSWORD_MAX",
    "REAP_EVERY_S",
    "RESUME_GRACE_S",
    "ROOM_CREATE_WINDOW_S",
    "ROOM_TTL_S",
    "STATE_ENV",
    "TRAVEL_MODES",
    "UNPLACED_GRACE_S",
    "Member",
    "Room",
    "RoomHub",
    "app",
    "clean_code",
    "clean_name",
    "clean_password",
    "clean_point",
    "dedupe_name",
    "format_code",
    "friends_payload",
    "health",
    "lifespan",
    "password_hash_matches",
    "password_hex",
    "place_pin",
    "public_friend",
    "public_friends",
    "rooms_ws",
]

logger = logging.getLogger(__name__)

MAX_ROOMS = 500
MAX_CONNECTIONS_PER_IP = 10
MAX_ROOM_CREATES_PER_IP = 5
ROOM_CREATE_WINDOW_S = 600.0
MAX_WS_MSGS_PER_S = 15
MAX_BAD_PASSWORD_TRIES = 5
BAD_PASSWORD_WINDOW_S = 60.0
MAX_BAD_CODE_TRIES = 15
BAD_CODE_WINDOW_S = 60.0
ROOM_TTL_S = 12 * 60 * 60
# Keep a dropped seat just long enough for an F5 refresh (1–3s), then clear it quickly.
# Visitors who never placed a pin disappear even faster.
RESUME_GRACE_S = 15.0
UNPLACED_GRACE_S = 8.0
REAP_EVERY_S = 2.0
STATE_ENV = "TRN_ROOMS_STATE"


class RoomHub:
    def __init__(
        self,
        now: Callable[[], float] = time.monotonic,
        ttl_s: float = ROOM_TTL_S,
        grace_s: float = RESUME_GRACE_S,
        unplaced_grace_s: float | None = None,
        max_rooms: int = MAX_ROOMS,
    ) -> None:
        self.rooms: dict[str, Room] = {}
        self.socket_room: dict[int, str] = {}
        self.now = now
        self.ttl_s = ttl_s
        self.grace_s = grace_s
        self.unplaced_grace_s = (
            UNPLACED_GRACE_S
            if unplaced_grace_s is None and grace_s == RESUME_GRACE_S
            else (grace_s if unplaced_grace_s is None else unplaced_grace_s)
        )
        self.max_rooms = max_rooms
        self._closing: set[int] = set()
        self._ws_ip: dict[int, str] = {}
        self._ip_conns: dict[str, int] = {}
        self._create_limiter = SlidingWindowLimiter(MAX_ROOM_CREATES_PER_IP, ROOM_CREATE_WINDOW_S, clock=now)
        self._bad_pw_limiter = SlidingWindowLimiter(MAX_BAD_PASSWORD_TRIES, BAD_PASSWORD_WINDOW_S, clock=now)
        self._bad_code_limiter = SlidingWindowLimiter(MAX_BAD_CODE_TRIES, BAD_CODE_WINDOW_S, clock=now)

    def open_connection(self, ip: str, ws: Any) -> bool:
        """Register a socket for per-IP rate limiting. Returns False if the IP is at capacity."""
        if self._ip_conns.get(ip, 0) >= MAX_CONNECTIONS_PER_IP:
            return False
        self._ip_conns[ip] = self._ip_conns.get(ip, 0) + 1
        self._ws_ip[id(ws)] = ip
        return True

    def close_connection(self, ws: Any) -> None:
        """Unregister a socket previously registered via open_connection."""
        ip = self._ws_ip.pop(id(ws), None)
        if ip is None:
            return
        remaining = self._ip_conns.get(ip, 1) - 1
        if remaining <= 0:
            self._ip_conns.pop(ip, None)
        else:
            self._ip_conns[ip] = remaining

    def sweep(self) -> None:
        expired = [code for code, room in self.rooms.items() if self.now() - room.touched > self.ttl_s]
        for code in expired:
            room = self.rooms.pop(code)
            for member in room.members.values():
                if member.ws is not None:
                    self.socket_room.pop(id(member.ws), None)

    async def reap(self) -> None:
        """Drop expired rooms and seats whose socket has been gone past the grace period."""
        self.sweep()
        now = self.now()
        for code, room in list(self.rooms.items()):
            gone = [
                member_id
                for member_id, member in room.members.items()
                if member.away_since is not None
                and now - member.away_since
                > (self.grace_s if member.placed else self.unplaced_grace_s)
            ]
            if not gone:
                continue
            for member_id in gone:
                room.members.pop(member_id, None)
            if not room.members:
                self.rooms.pop(code, None)
                continue
            await self._broadcast(room, friends_payload(room))

    def _new_code(self) -> str | None:
        if len(self.rooms) >= 10000:
            return None
        for _ in range(32):
            code = format_code(secrets.randbelow(10000))
            if code not in self.rooms:
                return code
        for number in range(10000):
            code = format_code(number)
            if code not in self.rooms:
                return code
        return None

    def _room_of(self, ws: Any) -> tuple[Room, Member] | None:
        code = self.socket_room.get(id(ws))
        if code is None:
            return None
        room = self.rooms.get(code)
        if room is None:
            return None
        member_id = room.by_ws.get(id(ws))
        if member_id is None:
            return None
        member = room.members.get(member_id)
        if member is None:
            return None
        return room, member

    async def _send(self, ws: Any, payload: dict[str, Any]) -> None:
        await ws.send_json(payload)

    async def _broadcast(self, room: Room, payload: dict[str, Any], exclude: Any = None) -> None:
        dead: list[Any] = []
        for member in list(room.members.values()):
            if member.ws is None or member.ws is exclude:
                continue
            try:
                await member.ws.send_json(payload)
            except (OSError, RuntimeError, WebSocketDisconnect):
                dead.append(member.ws)
        for ws in dead:
            await self.disconnect(ws)

    def _add_member(
        self,
        room: Room,
        ws: Any,
        name: object,
        point: tuple[float, float] | None,
        token: str | None = None,
    ) -> Member:
        used = {member.slot for member in room.members.values()}
        slot = next(index for index in range(MAX_FRIENDS) if index not in used)
        fallback = f"朋友{LETTERS[slot]}"
        chosen = clean_name(name, fallback)
        if chosen == "":
            chosen = fallback
        taken = {member.name for member in room.members.values()}
        chosen = dedupe_name(chosen, taken)
        if point is None:
            # Not placed yet: a default spot, nudged per seat so two new pins are not on one pixel.
            lng, lat = place_pin(DEFAULT_LNG, DEFAULT_LAT, slot)
            placed = False
        elif self._spot_taken(room, point):
            lng, lat = place_pin(point[0], point[1], slot)
            placed = True
        else:
            # A browser coming back after its seat expired sends its own last spot: keep it exact.
            lng, lat = point
            placed = True
        member = Member(
            member_id=f"f{secrets.token_hex(4)}",
            slot=slot,
            name=chosen,
            color=FRIEND_COLORS[slot],
            lng=lng,
            lat=lat,
            placed=placed,
            ws=ws,
            resume=token or secrets.token_urlsafe(16),
        )
        room.members[member.member_id] = member
        room.by_ws[id(ws)] = member.member_id
        self.socket_room[id(ws)] = room.code
        room.touched = self.now()
        return member

    @staticmethod
    def _spot_taken(room: Room, point: tuple[float, float]) -> bool:
        return any(
            member.placed
            and abs(member.lng - point[0]) < SAME_SPOT_DEG
            and abs(member.lat - point[1]) < SAME_SPOT_DEG
            for member in room.members.values()
        )

    def _token_in_use(self, token: str) -> bool:
        return any(
            hmac.compare_digest(member.resume.encode(), token.encode())
            for room in self.rooms.values()
            for member in room.members.values()
        )

    def _resumable(self, room: Room, token: object) -> Member | None:
        cleaned = clean_resume_token(token)
        if cleaned is None:
            return None
        for member in room.members.values():
            if hmac.compare_digest(member.resume.encode(), cleaned.encode()):
                return member
        return None

    def _rebind(self, room: Room, member: Member, ws: Any, point: tuple[float, float] | None) -> None:
        old = member.ws
        if old is not None and old is not ws:
            # The browser noticed the drop before the server did. Its late
            # disconnect then finds nothing to remove.
            room.by_ws.pop(id(old), None)
            self.socket_room.pop(id(old), None)
        member.ws = ws
        member.away_since = None
        if point is not None:
            member.lng, member.lat = point
            member.placed = True
        room.by_ws[id(ws)] = member.member_id
        self.socket_room[id(ws)] = room.code
        room.touched = self.now()

    async def create(self, ws: Any, msg: dict[str, Any]) -> None:
        if id(ws) in self.socket_room:
            await self._send(ws, error_payload(MSG_IN_ROOM))
            return
        await self.reap()
        if len(self.rooms) >= self.max_rooms:
            await self._send(ws, error_payload(MSG_ROOMS_FULL))
            return
        ip = self._ws_ip.get(id(ws))
        if ip is not None:
            allowed, _retry = self._create_limiter.allow(ip)
            if not allowed:
                await self._send(ws, error_payload(MSG_CREATE_LIMIT))
                return
        password = clean_password(msg.get("password", ""))
        if password is None:
            await self._send(ws, error_payload(MSG_PASSWORD_LONG))
            return
        location_mode = clean_location_mode(msg.get("location_mode"))
        if location_mode is None:
            await self._send(ws, error_payload(MSG_BAD_MODE))
            return
        point = clean_point(msg)
        if point is None and has_point_fields(msg):
            await self._send(ws, error_payload(MSG_OFF_ISLAND))
            return
        code = self._new_code()
        if code is None:
            await self._send(ws, error_payload(MSG_NO_NEW))
            return
        token = clean_chosen_token(msg.get("resume"))
        if token is not None and self._token_in_use(token):
            token = None
        room = Room(
            code=code,
            password_hash=password_hex(password),
            touched=self.now(),
            location_mode=location_mode,
        )
        self.rooms[code] = room
        member = self._add_member(room, ws, msg.get("name"), point, token)
        room.host_id = member.member_id
        await self._send(ws, room_reply_payload(room, member))

    async def join(self, ws: Any, msg: dict[str, Any]) -> None:
        if id(ws) in self.socket_room:
            await self._send(ws, error_payload(MSG_IN_ROOM))
            return
        await self.reap()
        code = clean_code(msg.get("code"))
        if code is None:
            await self._send(ws, error_payload(MSG_CODE))
            return
        room = self.rooms.get(code)
        ip = self._ws_ip.get(id(ws), "unknown")
        if room is None:
            allowed, _retry = self._bad_code_limiter.allow(ip)
            await self._send(ws, error_payload(MSG_NO_ROOM if allowed else MSG_CODE_LIMIT))
            return
        password = clean_password(msg.get("password", ""))
        if password is None:
            await self._send(ws, error_payload(MSG_PASSWORD_LONG))
            return
        if room.password_hash != "":
            pw_key = f"{ip}:{code}"
            limited, _retry = self._bad_pw_limiter.is_limited(pw_key)
            if limited:
                await self._send(ws, error_payload(MSG_PASSWORD_LIMIT))
                return
            if not password_hash_matches(room.password_hash, password):
                allowed, _retry = self._bad_pw_limiter.allow(pw_key)
                err = MSG_PASSWORD if allowed else MSG_PASSWORD_LIMIT
                await self._send(ws, error_payload(err))
                return
        point = clean_point(msg)
        if point is None and has_point_fields(msg):
            await self._send(ws, error_payload(MSG_OFF_ISLAND))
            return
        member = self._resumable(room, msg.get("resume"))
        if member is not None:
            self._rebind(room, member, ws, point)
        else:
            if len(room.members) >= MAX_FRIENDS:
                await self._send(ws, error_payload(MSG_FULL))
                return
            # The browser's own token: a second join racing this one finds this seat.
            token = clean_chosen_token(msg.get("resume"))
            if token is not None and self._token_in_use(token):
                token = None
            member = self._add_member(room, ws, msg.get("name"), point, token)
        await self._send(ws, room_reply_payload(room, member))
        await self._broadcast(
            room,
            friends_payload(room),
            exclude=ws,
        )

    async def move(self, ws: Any, msg: dict[str, Any]) -> None:
        found = self._room_of(ws)
        if found is None:
            await self._send(ws, error_payload(MSG_NEED_ROOM))
            return
        room, member = found
        point = clean_point(msg)
        if point is None:
            await self._send(ws, error_payload(MSG_OFF_ISLAND))
            return
        # The socket owns the pin. A friend id in the message is ignored.
        member.lng, member.lat = point
        member.placed = True
        room.touched = self.now()
        await self._broadcast(
            room,
            friends_payload(room),
            exclude=ws,
        )

    async def rename(self, ws: Any, msg: dict[str, Any]) -> None:
        found = self._room_of(ws)
        if found is None:
            await self._send(ws, error_payload(MSG_NEED_ROOM))
            return
        room, member = found
        requested = clean_name(msg.get("name"), member.name)
        if requested == "":
            requested = member.name
        taken = {other.name for other in room.members.values() if other.member_id != member.member_id}
        resolved = dedupe_name(requested, taken)
        member.name = resolved
        room.touched = self.now()
        # Tell the sender too when a duplicate forced a numeric suffix.
        await self._broadcast(
            room,
            friends_payload(room),
            exclude=None if resolved != requested else ws,
        )

    async def set_mode(self, ws: Any, msg: dict[str, Any]) -> None:
        found = self._room_of(ws)
        if found is None:
            await self._send(ws, error_payload(MSG_NEED_ROOM))
            return
        room, member = found
        ensure_host(room)
        if member.member_id != room.host_id:
            await self._send(ws, error_payload(MSG_HOST_ONLY))
            return
        mode = clean_location_mode(msg.get("location_mode"))
        if mode is None or msg.get("location_mode") is None:
            await self._send(ws, error_payload(MSG_BAD_MODE))
            return
        room.location_mode = mode
        room.touched = self.now()
        await self._broadcast(room, friends_payload(room))

    async def set_travel_mode(self, ws: Any, msg: dict[str, Any]) -> None:
        found = self._room_of(ws)
        if found is None:
            await self._send(ws, error_payload(MSG_NEED_ROOM))
            return
        room, member = found
        mode = clean_travel_mode(msg.get("mode"))
        if mode is None or msg.get("mode") is None:
            await self._send(ws, error_payload(MSG_BAD_MODE))
            return
        member.travel_mode = mode
        room.touched = self.now()
        await self._broadcast(room, friends_payload(room))

    async def leave(self, ws: Any) -> None:
        await self.disconnect(ws, keep_seat=False)
        await self._send(ws, {"op": "left"})

    async def disconnect(self, ws: Any, keep_seat: bool = True) -> None:
        """Unbind a socket. Without an explicit leave the seat waits for a resume."""
        key = id(ws)
        if key in self._closing:
            return
        self._closing.add(key)
        try:
            code = self.socket_room.pop(key, None)
            if code is None:
                return
            room = self.rooms.get(code)
            if room is None:
                return
            member_id = room.by_ws.pop(key, None)
            room.touched = self.now()
            if member_id is not None and keep_seat:
                member = room.members.get(member_id)
                if member is not None:
                    member.ws = None
                    member.away_since = self.now()
                    # Others see the seat as waiting, not gone.
                    await self._broadcast(room, friends_payload(room))
                return
            if member_id is not None:
                room.members.pop(member_id, None)
            if not room.members:
                self.rooms.pop(code, None)
                return
            await self._broadcast(room, friends_payload(room))
        finally:
            self._closing.discard(key)

    async def handle(self, ws: Any, msg: object) -> None:
        if not isinstance(msg, dict):
            await self._send(ws, error_payload(MSG_BAD))
            return
        op = msg.get("op")
        if op == "create":
            await self.create(ws, msg)
        elif op == "join":
            await self.join(ws, msg)
        elif op == "move":
            await self.move(ws, msg)
        elif op == "rename":
            await self.rename(ws, msg)
        elif op == "set_mode":
            await self.set_mode(ws, msg)
        elif op == "set_travel_mode":
            await self.set_travel_mode(ws, msg)
        elif op == "leave":
            await self.leave(ws)
        elif op == "ping":
            # The browser checks the line is still alive (a sleeping tab may not notice a drop).
            await self._send(ws, {"op": "pong", "in_room": self._room_of(ws) is not None})
        else:
            await self._send(ws, error_payload(MSG_BAD))

    def snapshot(self) -> dict[str, Any]:
        """Rooms as JSON. Times are ages, because the clock is monotonic and restarts."""
        now = self.now()
        rooms = []
        for room in self.rooms.values():
            members = []
            for member in room.members.values():
                away = 0.0 if member.away_since is None else now - member.away_since
                members.append(
                    {
                        "id": member.member_id,
                        "slot": member.slot,
                        "name": member.name,
                        "lng": member.lng,
                        "lat": member.lat,
                        "placed": member.placed,
                        "resume": member.resume,
                        "away_s": away,
                        "mode": member.travel_mode,
                    }
                )
            rooms.append(
                {
                    "code": room.code,
                    "password_hash": room.password_hash,
                    "idle_s": now - room.touched,
                    "host_id": room.host_id,
                    "location_mode": room.location_mode,
                    "members": members,
                }
            )
        return {"version": 1, "rooms": rooms}

    def restore(self, data: object) -> None:
        """Load a snapshot. Every seat starts away: its browser rejoins with its token."""
        if not isinstance(data, dict) or data.get("version") != 1 or not isinstance(data.get("rooms"), list):
            return
        now = self.now()
        for item in data["rooms"]:
            try:
                if not isinstance(item, dict):
                    continue
                code = clean_code(item["code"])
                if "password_hash" in item:
                    password_hash = clean_password_hash(item["password_hash"])
                    if password_hash is None:
                        continue
                else:
                    password = clean_password(item["password"])
                    if password is None:
                        continue
                    password_hash = password_hex(password)
                if code is None or code in self.rooms:
                    continue
                room_mode = clean_location_mode(item.get("location_mode")) or "free"
                host_id = item.get("host_id") if isinstance(item.get("host_id"), str) else ""
                room = Room(
                    code=code,
                    password_hash=password_hash,
                    touched=now - float(item["idle_s"]),
                    host_id=host_id,
                    location_mode=room_mode,
                )
                for raw in item["members"][:MAX_FRIENDS]:
                    if not isinstance(raw, dict):
                        continue
                    raw_slot = raw["slot"]
                    if isinstance(raw_slot, bool) or not isinstance(raw_slot, int):
                        continue
                    resume = clean_resume_token(raw.get("resume"))
                    point = clean_point(raw)
                    if not 0 <= raw_slot < MAX_FRIENDS or resume is None or point is None:
                        continue
                    away_s = float(raw.get("away_s", 0.0))
                    placed = bool(raw["placed"])
                    limit = self.grace_s if placed else self.unplaced_grace_s
                    if away_s > limit:
                        continue
                    member = Member(
                        member_id=str(raw["id"]),
                        slot=raw_slot,
                        name=clean_name(raw["name"], f"朋友{LETTERS[raw_slot]}"),
                        color=FRIEND_COLORS[raw_slot],
                        lng=point[0],
                        lat=point[1],
                        placed=placed,
                        ws=None,
                        resume=resume,
                        away_since=now - away_s,
                        travel_mode=clean_travel_mode(raw.get("mode")) or "car",
                    )
                    room.members[member.member_id] = member
                if room.members:
                    ensure_host(room)
                    self.rooms[code] = room
            except (KeyError, TypeError, ValueError):
                continue


def _load_state(hub: RoomHub, path: str | None) -> None:
    if not path:
        return
    try:
        with open(path, encoding="utf-8") as handle:
            hub.restore(json.load(handle))
    except (OSError, ValueError):
        return


def _save_state(hub: RoomHub, path: str | None) -> None:
    if not path:
        return
    tmp = f"{path}.tmp"
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(hub.snapshot(), handle, ensure_ascii=False)
        os.replace(tmp, path)
    except OSError:
        return


@asynccontextmanager
async def lifespan(app: FastAPI):
    hub = RoomHub()
    state_path = os.environ.get(STATE_ENV) or None
    _load_state(hub, state_path)
    app.state.hub = hub

    async def reap_forever() -> None:
        while True:
            await asyncio.sleep(REAP_EVERY_S)
            try:
                await hub.reap()
            except Exception:
                logger.exception("Room reaper failed; continuing.")

    task = asyncio.create_task(reap_forever())
    try:
        yield
    finally:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task
        _save_state(hub, state_path)
        app.state.hub = None


app = FastAPI(title="台灣道路網路演算法遊樂場房間", lifespan=lifespan)


@app.get("/rooms/health")
def health() -> dict[str, bool]:
    return {"ok": True}


@app.websocket("/rooms/ws")
async def rooms_ws(websocket: WebSocket) -> None:
    origin = websocket.headers.get("origin")
    if not is_allowed_origin(origin, os.environ.get("TRN_ALLOWED_ORIGINS", "")):
        await websocket.close(code=1008, reason=MSG_BAD_ORIGIN)
        return
    hub: RoomHub = websocket.app.state.hub
    ip = client_ip(websocket.headers, websocket.client.host if websocket.client else None)
    if not hub.open_connection(ip, websocket):
        await websocket.accept()
        await websocket.send_json(error_payload(MSG_TOO_MANY_CONNS))
        await websocket.close(code=1008)
        return
    msg_limiter = SlidingWindowLimiter(MAX_WS_MSGS_PER_S, 1.0)
    try:
        await websocket.accept()
        while True:
            raw = await websocket.receive_text()
            if len(raw) > MAX_MESSAGE_CHARS:
                await websocket.send_json(error_payload(MSG_TOO_BIG))
                continue
            allowed, _retry = msg_limiter.allow("ws")
            if not allowed:
                await websocket.send_json(error_payload(MSG_RATE_LIMIT))
                continue
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                await websocket.send_json(error_payload(MSG_BAD))
                continue
            await hub.handle(websocket, msg)
    except WebSocketDisconnect:
        pass
    finally:
        await hub.disconnect(websocket)
        hub.close_connection(websocket)
