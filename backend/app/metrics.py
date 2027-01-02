"""Anonymous daily aggregate SQLite counter for funnel metrics (zero PII)."""

from __future__ import annotations

import logging
import sqlite3
import threading
from collections.abc import Callable, Iterable
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Literal

logger = logging.getLogger(__name__)

EventName = Literal["solve_ok", "shop_select", "maps_open", "share_copy"]
TravelMode = Literal["car", "scooter", "mixed"]

ALLOWED_EVENTS: tuple[EventName, ...] = (
    "solve_ok",
    "shop_select",
    "maps_open",
    "share_copy",
)
ALLOWED_MODES: tuple[TravelMode, ...] = ("car", "scooter", "mixed")

SQLITE_BUSY_TIMEOUT_MS = 5000

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS funnel_metrics (
    day TEXT NOT NULL,
    event TEXT NOT NULL,
    mode TEXT NOT NULL,
    room INTEGER NOT NULL CHECK (room IN (0, 1)),
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, event, mode, room)
)
"""


def _utc_today() -> date:
    return datetime.now(UTC).date()


def classify_mode(modes: Iterable[str]) -> TravelMode:
    """Derive aggregate travel mode (car | scooter | mixed) from friend modes."""
    has_car = False
    has_scooter = False
    for mode in modes:
        if mode == "scooter":
            has_scooter = True
        else:
            has_car = True
    if has_car and has_scooter:
        return "mixed"
    if has_scooter:
        return "scooter"
    return "car"


def _aggregate_window(
    rows: Iterable[tuple[str, str, int, int]],
    start: date,
    end: date,
    days: int,
) -> dict:
    by_event: dict[str, int] = {event: 0 for event in ALLOWED_EVENTS}
    by_mode: dict[str, int] = {mode: 0 for mode in ALLOWED_MODES}
    by_room = {"solo": 0, "room": 0}
    total = 0
    for event, mode, room_int, count in rows:
        if event in by_event:
            by_event[event] += count
        if mode in by_mode:
            by_mode[mode] += count
        by_room["room" if room_int else "solo"] += count
        total += count
    return {
        "days": days,
        "start_day": start.isoformat(),
        "end_day": end.isoformat(),
        "total": total,
        "by_event": by_event,
        "by_mode": by_mode,
        "by_room": by_room,
    }


class MetricsStore:
    """Thread-safe daily aggregate counter backed by SQLite with in-memory fallback."""

    def __init__(
        self,
        db_path: str | Path | None = None,
        *,
        clock: Callable[[], date] | None = None,
    ) -> None:
        self._db_path = Path(db_path) if db_path is not None else None
        self._clock = clock or _utc_today
        self._lock = threading.Lock()
        self._conn: sqlite3.Connection | None = None
        self._mem: dict[tuple[str, str, str, int], int] = {}
        self._init_db()

    def _init_db(self) -> None:
        if self._db_path is None:
            return
        try:
            self._db_path.parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(str(self._db_path), check_same_thread=False)
            conn.execute(f"PRAGMA busy_timeout = {SQLITE_BUSY_TIMEOUT_MS};")
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.execute(_SCHEMA_SQL)
            conn.commit()
            self._conn = conn
        except (sqlite3.Error, OSError):
            logger.warning("Funnel metrics SQLite unavailable; using in-memory fallback.")
            self._conn = None

    def record(
        self,
        event: str,
        mode: str,
        room: bool,
        *,
        day: date | None = None,
    ) -> None:
        if event not in ALLOWED_EVENTS:
            raise ValueError(f"unsupported metrics event: {event!r}")
        if mode not in ALLOWED_MODES:
            raise ValueError(f"unsupported metrics mode: {mode!r}")
        if not isinstance(room, bool):
            raise TypeError("metrics room flag must be a bool")

        day_key = (day or self._clock()).isoformat()
        room_int = 1 if room else 0
        with self._lock:
            if self._conn is not None:
                try:
                    self._conn.execute(
                        """
                        INSERT INTO funnel_metrics (day, event, mode, room, count)
                        VALUES (?, ?, ?, ?, 1)
                        ON CONFLICT(day, event, mode, room)
                        DO UPDATE SET count = count + 1
                        """,
                        (day_key, event, mode, room_int),
                    )
                    self._conn.commit()
                    return
                except sqlite3.Error:
                    logger.warning("Funnel metrics write failed.")
            key = (day_key, event, mode, room_int)
            self._mem[key] = self._mem.get(key, 0) + 1

    def _query_window(self, start: date, end: date) -> list[tuple[str, str, int, int]]:
        start_key = start.isoformat()
        end_key = end.isoformat()
        with self._lock:
            if self._conn is not None:
                try:
                    return self._conn.execute(
                        """
                        SELECT event, mode, room, SUM(count)
                        FROM funnel_metrics
                        WHERE day >= ? AND day <= ?
                        GROUP BY event, mode, room
                        """,
                        (start_key, end_key),
                    ).fetchall()
                except sqlite3.Error:
                    logger.warning("Funnel metrics read failed.")
                    return []
            grouped: dict[tuple[str, str, int], int] = {}
            for (day_key, event, mode, room_int), count in self._mem.items():
                if start_key <= day_key <= end_key:
                    gkey = (event, mode, room_int)
                    grouped[gkey] = grouped.get(gkey, 0) + count
            return [(e, m, r, c) for (e, m, r), c in grouped.items()]

    def summary(self, *, today: date | None = None) -> dict:
        ref = today or self._clock()
        start_7d = ref - timedelta(days=6)
        start_30d = ref - timedelta(days=29)
        rows_7d = self._query_window(start_7d, ref)
        rows_30d = self._query_window(start_30d, ref)
        return {
            "as_of": ref.isoformat(),
            "window_7d": _aggregate_window(rows_7d, start_7d, ref, days=7),
            "window_30d": _aggregate_window(rows_30d, start_30d, ref, days=30),
        }

    def close(self) -> None:
        with self._lock:
            if self._conn is not None:
                try:
                    self._conn.close()
                except sqlite3.Error:
                    pass
                self._conn = None
