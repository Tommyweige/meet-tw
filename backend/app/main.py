"""FastAPI app for the playground (spec section 10).

Start: ``python -m uvicorn app.main:app --app-dir backend --port 8000``. The cache
directory comes from env ``TRN_CACHE_DIR`` (default ``backend/data/cache``). Without a
cache the app still starts; graph endpoints then answer 503.
"""

from __future__ import annotations

import hmac
import os
import threading
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Literal

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, Response
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    field_validator,
    model_validator,
)
from starlette.middleware.gzip import DEFAULT_EXCLUDED_CONTENT_TYPES, GZipMiddleware

from app import coverage, metro
from app.geocode import Geocoder, GeocodeUnavailable
from app.metrics import EventName, MetricsStore, TravelMode, classify_mode
from app.places.categories import SHOP_CATEGORY_IDS, ordered_categories
from app.places.google_place_id import GooglePlaceIdResolver
from app.places.google_text_search import GoogleProTextSearch
from app.ratelimit import SlidingWindowLimiter, client_ip
from app.service import (
    DATA_SOURCE,
    DESTINATION_ID,
    PREPROCESS_HINT,
    PlaygroundService,
    RunNotFoundError,
    has_exact_local_match,
    load_service,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CACHE_DIR = REPO_ROOT / "backend" / "data" / "cache"
MAX_EVENTS_LIMIT = 10_000
BUNDLE_MEDIA_TYPE = "application/octet-stream"
GEOCODE_EMPTY_QUERY = "請輸入要搜尋的地點"
GEOCODE_UNAVAILABLE = "搜尋服務暫時無法使用，請直接在地圖上點選。"
OFF_ISLAND_MESSAGE = "不在台灣本島"


@asynccontextmanager
async def lifespan(app: FastAPI):
    cache_dir = os.environ.get("TRN_CACHE_DIR") or str(DEFAULT_CACHE_DIR)
    app.state.service = load_service(cache_dir)
    place_cache = (
        os.environ.get("TRN_GOOGLE_PLACE_CACHE")
        or str(Path(cache_dir) / "google_place_ids.sqlite")
    )
    google_search = GoogleProTextSearch(quota_db_path=place_cache)
    app.state.google_places = GooglePlaceIdResolver(cache_path=place_cache)
    app.state.google_search = google_search
    metrics_db = (
        os.environ.get("TRN_METRICS_DB")
        or str(Path(cache_dir) / "metrics.sqlite")
    )
    app.state.metrics = MetricsStore(db_path=metrics_db)
    app.state.solve_limiter.reset()
    app.state.geocode_limiter.reset()
    app.state.suggest_limiter.reset()
    app.state.dijkstra_limiter.reset()
    app.state.snap_limiter.reset()
    app.state.google_id_limiter.reset()
    app.state.runs_limiter.reset()
    app.state.metrics_limiter.reset()
    if app.state.service is not None:
        app.state.service.google_search = google_search
    yield
    if app.state.metrics is not None:
        app.state.metrics.close()
    app.state.metrics = None
    if app.state.google_search is not None:
        app.state.google_search.close()
    app.state.google_search = None
    if app.state.google_places is not None:
        app.state.google_places.close()
    app.state.google_places = None
    app.state.service = None


app = FastAPI(title="台灣道路網路演算法遊樂場", lifespan=lifespan)
# Level 6 instead of the default 9: on the whole-Taiwan roads payload it is ~4x faster
# for <1% larger output. Array bundles (application/octet-stream) skip the middleware: the
# .bin routes serve a once-per-run cached gzip instead.
app.add_middleware(
    GZipMiddleware,
    minimum_size=1000,
    compresslevel=6,
    exclude_content_types=(*DEFAULT_EXCLUDED_CONTENT_TYPES, BUNDLE_MEDIA_TYPE),
)
# One process-wide geocoder so its throttle and cache are shared; tests replace it.
app.state.geocoder = Geocoder()
app.state.google_places = GooglePlaceIdResolver()
app.state.metrics = MetricsStore()
app.state.solve_limiter = SlidingWindowLimiter(limit=8, window_s=60.0)
app.state.geocode_limiter = SlidingWindowLimiter(limit=10, window_s=60.0)
app.state.suggest_limiter = SlidingWindowLimiter(limit=60, window_s=60.0)
app.state.dijkstra_limiter = SlidingWindowLimiter(limit=20, window_s=60.0)
app.state.snap_limiter = SlidingWindowLimiter(limit=30, window_s=60.0)
app.state.google_id_limiter = SlidingWindowLimiter(limit=30, window_s=60.0)
app.state.runs_limiter = SlidingWindowLimiter(limit=120, window_s=60.0)
app.state.metrics_limiter = SlidingWindowLimiter(limit=120, window_s=60.0)
app.state.solve_slots = threading.BoundedSemaphore(3)


def _rate_limit(state_attr: str, detail: str):
    """Build a FastAPI dependency that enforces a named ``app.state`` limiter and returns the client IP."""

    def _dep(request: Request) -> str:
        ip = client_ip(request.headers, request.client.host if request.client else None)
        limiter: SlidingWindowLimiter = getattr(request.app.state, state_attr)
        allowed, retry_after = limiter.allow(ip)
        if not allowed:
            raise HTTPException(
                status_code=429,
                detail=detail,
                headers={"Retry-After": str(retry_after)},
            )
        return ip

    return _dep


def _solve_slot(request: Request):
    """Acquire one process-wide solve concurrency slot for the duration of a request."""
    slots: threading.BoundedSemaphore = request.app.state.solve_slots
    if not slots.acquire(timeout=0.2):
        raise HTTPException(status_code=429, detail="目前使用人數較多，請稍候幾秒再試")
    try:
        yield
    finally:
        slots.release()


_solve_ip_dep = _rate_limit("solve_limiter", "操作太頻繁，請稍候幾秒再試")
SolveIp = Annotated[str, Depends(_solve_ip_dep)]
SolveRateLimit = Depends(_solve_ip_dep)
GeocodeRateLimit = Depends(_rate_limit("geocode_limiter", "搜尋太頻繁，請稍候再試"))
SuggestRateLimit = Depends(_rate_limit("suggest_limiter", "搜尋太頻繁，請稍候再試"))
DijkstraRateLimit = Depends(_rate_limit("dijkstra_limiter", "操作太頻繁，請稍候幾秒再試"))
SnapRateLimit = Depends(_rate_limit("snap_limiter", "操作太頻繁，請稍候再試"))
GoogleIdRateLimit = Depends(_rate_limit("google_id_limiter", "查詢太頻繁，請稍候再試"))
RunsRateLimit = Depends(_rate_limit("runs_limiter", "請求過於頻繁，請稍候再試"))
MetricsRateLimit = Depends(_rate_limit("metrics_limiter", "請求過於頻繁，請稍候再試"))
SolveSlot = Depends(_solve_slot)


# --- models -----------------------------------------------------------------------


class Friend(BaseModel):
    friend_id: str = Field(min_length=1)
    name: str
    lat: float = Field(ge=-90, le=90, allow_inf_nan=False)
    lng: float = Field(ge=-180, le=180, allow_inf_nan=False)
    color: str
    mode: Literal["car", "scooter"] = "car"


class LatLng(BaseModel):
    lat: float = Field(ge=-90, le=90, allow_inf_nan=False)
    lng: float = Field(ge=-180, le=180, allow_inf_nan=False)


class SolveRequest(BaseModel):
    """Without ``destination``: 2–20 friends and a 集合點 search. With it: 1–20 friends,
    each routed to the fixed destination; ``objective`` is then ignored."""

    friends: list[Friend] = Field(min_length=1, max_length=20)
    objective: Literal["min_sum", "minimax"] = "min_sum"
    destination: LatLng | None = None
    categories: list[str] = Field(default_factory=list, max_length=8)

    @field_validator("categories")
    @classmethod
    def known_categories(cls, values: list[str]) -> list[str]:
        unknown = [value for value in values if value not in SHOP_CATEGORY_IDS]
        if unknown:
            raise ValueError("unknown category")
        return ordered_categories(values)

    @field_validator("friends")
    @classmethod
    def unique_ids(cls, friends: list[Friend]) -> list[Friend]:
        ids = [f.friend_id for f in friends]
        if len(set(ids)) != len(ids):
            raise ValueError("friend_id must be unique")
        return friends

    @model_validator(mode="after")
    def two_friends_without_destination(self) -> SolveRequest:
        if self.destination is None and len(self.friends) < 2:
            raise ValueError("at least 2 friends are needed without a destination")
        if self.destination is not None and any(
            f.friend_id == DESTINATION_ID for f in self.friends
        ):
            raise ValueError(f"friend_id {DESTINATION_ID!r} is reserved for the destination")
        return self


class RouteRequest(BaseModel):
    source: LatLng
    target: LatLng


class SnapCheckPoint(BaseModel):
    id: str = Field(min_length=1, max_length=40)
    lng: float = Field(ge=coverage.MIN_LNG, le=coverage.MAX_LNG)
    lat: float = Field(ge=coverage.MIN_LAT, le=coverage.MAX_LAT)

    @model_validator(mode="after")
    def inside_main_island(self) -> SnapCheckPoint:
        if not coverage.contains(self.lng, self.lat):
            raise ValueError(OFF_ISLAND_MESSAGE)
        return self


class SnapCheckRequest(BaseModel):
    points: list[SnapCheckPoint] = Field(min_length=1, max_length=11)


class SnapCheckResult(BaseModel):
    id: str
    ok: bool
    snap_distance_m: float | None
    snapped_lng: float | None
    snapped_lat: float | None
    island: int | None


class SnapCheckResponse(BaseModel):
    points: list[SnapCheckResult]


class Health(BaseModel):
    ok: bool


class GraphStatus(BaseModel):
    loaded: bool
    data_source: str
    data_version: str | None
    node_count: int
    edge_count: int
    scooter_mask_available: bool = False


class Meeting(BaseModel):
    node_id: int
    lon: float
    lat: float
    county: str | None
    district: str | None
    road: str | None
    name: str | None = None
    google_place_id: str | None = None


class FriendRoute(BaseModel):
    friend_id: str
    name: str
    color: str
    mode: Literal["car", "scooter"] = "car"
    snapped_lon: float
    snapped_lat: float
    snap_distance_m: float
    distance_m: float
    duration_s: float | None = None
    path: list[list[float]]
    visited_nodes: int
    explored_edges: int
    execution_time_ms: float


class Place(BaseModel):
    place_id: str
    name: str
    category: str
    lon: float
    lat: float
    distance_m: float


class ShopLeg(BaseModel):
    friend_id: str
    name: str
    distance_m: float
    duration_s: float | None = None
    path: list[list[float]]


class Shop(BaseModel):
    place_id: str
    name: str
    category: str
    lon: float
    lat: float
    county: str | None
    district: str | None
    total_distance_m: float
    max_distance_m: float
    total_duration_s: float | None = None
    max_duration_s: float | None = None
    friends: list[ShopLeg]
    google_place_id: str | None = None


class SolveOk(BaseModel):
    status: Literal["ok"]
    run_id: str
    objective: str
    region_bbox: list[float]
    meeting: Meeting
    total_distance_m: float
    max_distance_m: float
    total_duration_s: float | None = None
    max_duration_s: float | None = None
    tie_note: str
    friends: list[FriendRoute]
    nearby_places: list[Place]
    shops: list[Shop] = Field(default_factory=list)
    notes: list[str]


class SnapFailedFriend(BaseModel):
    friend_id: str
    name: str
    reason: str | None
    snap_distance_m: float | None


class SnapFailed(BaseModel):
    status: Literal["snap_failed"]
    friends: list[SnapFailedFriend]
    message: str


class Unreachable(BaseModel):
    status: Literal["unreachable"]
    friend_ids: list[str]
    message: str


class NoShop(BaseModel):
    status: Literal["no_shop"]
    message: str


SolveResponse = Annotated[
    SolveOk | SnapFailed | Unreachable | NoShop, Field(discriminator="status")
]


class RouteEnd(BaseModel):
    snapped_lon: float
    snapped_lat: float
    snap_distance_m: float


class RouteOk(BaseModel):
    status: Literal["ok"]
    run_id: str
    kind: Literal["route"]
    region_bbox: list[float]
    source: RouteEnd
    target: RouteEnd
    distance_m: float
    path: list[list[float]]
    visited_nodes: int
    explored_edges: int
    execution_time_ms: float
    notes: list[str]


RouteResponse = Annotated[RouteOk | SnapFailed | Unreachable, Field(discriminator="status")]


class EventsPage(BaseModel):
    total: int
    events: list[dict]


class GeocodeResult(BaseModel):
    name: str
    address: str
    lat: float
    lng: float
    kind: str | None = None


class GeocodeResponse(BaseModel):
    results: list[GeocodeResult]


class PlaceSuggestion(BaseModel):
    name: str
    category: str
    lng: float
    lat: float
    county: str | None
    district: str | None


class PlaceSuggestResponse(BaseModel):
    suggestions: list[PlaceSuggestion]


class MetroStationOut(BaseModel):
    name: str
    lon: float
    lat: float


class MetroRouteOut(BaseModel):
    id: str
    system: str
    line_id: str
    name: str
    color: str
    paths: list[list[list[float]]]
    stations: list[MetroStationOut] = Field(default_factory=list)


class MetroRoutesResponse(BaseModel):
    routes: list[MetroRouteOut]


# --- dependencies -------------------------------------------------------------------


def get_service(request: Request) -> PlaygroundService:
    service = getattr(request.app.state, "service", None)
    if service is None:
        raise HTTPException(status_code=503, detail=PREPROCESS_HINT)
    return service


Service = Annotated[PlaygroundService, Depends(get_service)]


def get_geocoder(request: Request) -> Geocoder:
    return request.app.state.geocoder


GeocoderDep = Annotated[Geocoder, Depends(get_geocoder)]


def _not_found(exc: RunNotFoundError) -> HTTPException:
    return HTTPException(status_code=404, detail=f"找不到 {exc.args[0]}")


# --- routes -------------------------------------------------------------------------


@app.get("/api/health", response_model=Health)
def health() -> Health:
    return Health(ok=True)


@app.get("/api/metro/routes", response_model=MetroRoutesResponse)
def metro_routes() -> MetroRoutesResponse:
    """捷運 routes drawn on the map, each in its operator's published line color."""
    return MetroRoutesResponse(routes=metro.metro_routes())


@app.get("/api/graph/status", response_model=GraphStatus)
def graph_status(request: Request) -> GraphStatus:
    service = getattr(request.app.state, "service", None)
    if service is None:
        return GraphStatus(
            loaded=False, data_source=DATA_SOURCE, data_version=None, node_count=0, edge_count=0
        )
    return GraphStatus(**service.status())


@app.get("/api/geocode", response_model=GeocodeResponse, dependencies=[GeocodeRateLimit])
async def geocode(
    request: Request,
    geocoder: GeocoderDep,
    q: Annotated[str, Query(min_length=1, max_length=100)],
    viewbox: str | None = None,
) -> GeocodeResponse:
    query = q.strip()
    if not query:
        raise HTTPException(status_code=422, detail=GEOCODE_EMPTY_QUERY)
    box = _parse_viewbox(viewbox)
    service = getattr(request.app.state, "service", None)
    local: list[dict] = []
    if service is not None:
        if box is not None:
            center_lon = (box[0] + box[2]) / 2
            center_lat = (box[1] + box[3]) / 2
        else:
            center_lon, center_lat = 120.96, 23.7
        if hasattr(service, "search_local_geocode"):
            local, exact_local = service.search_local_geocode(query, center_lon, center_lat)
        else:
            local = service.local_geocode(query, center_lon, center_lat)
            exact_local = has_exact_local_match(query, local)
        if exact_local:
            return GeocodeResponse(results=[GeocodeResult(**r) for r in local])
    try:
        results = await run_in_threadpool(geocoder.search, query, box)
    except GeocodeUnavailable:
        if local:
            return GeocodeResponse(results=[GeocodeResult(**r) for r in local])
        raise HTTPException(status_code=502, detail=GEOCODE_UNAVAILABLE) from None
    if not results and local:
        return GeocodeResponse(results=[GeocodeResult(**r) for r in local])
    return GeocodeResponse(results=[GeocodeResult(**r) for r in results])


def _parse_viewbox(viewbox: str | None) -> tuple[float, float, float, float] | None:
    if viewbox is None:
        return None
    detail = "viewbox 格式應為 minLng,minLat,maxLng,maxLat"
    parts = viewbox.split(",")
    if len(parts) != 4:
        raise HTTPException(status_code=422, detail=detail)
    try:
        min_lng, min_lat, max_lng, max_lat = (float(part) for part in parts)
    except ValueError:
        raise HTTPException(status_code=422, detail=detail) from None
    in_range = (
        100 <= min_lng <= 140
        and 100 <= max_lng <= 140
        and 10 <= min_lat <= 35
        and 10 <= max_lat <= 35
    )
    if not in_range or min_lng >= max_lng or min_lat >= max_lat:
        raise HTTPException(status_code=422, detail=detail)
    return (min_lng, min_lat, max_lng, max_lat)


def _parse_center(center: str) -> tuple[float, float]:
    detail = "center 格式應為 lng,lat"
    parts = center.split(",")
    if len(parts) != 2:
        raise HTTPException(status_code=422, detail=detail)
    try:
        lng, lat = (float(part) for part in parts)
    except ValueError:
        raise HTTPException(status_code=422, detail=detail) from None
    if not (-180.0 <= lng <= 180.0 and -90.0 <= lat <= 90.0):
        raise HTTPException(status_code=422, detail=detail)
    return lng, lat


@app.get(
    "/api/places/suggest",
    response_model=PlaceSuggestResponse,
    dependencies=[SuggestRateLimit],
)
def places_suggest(
    request: Request,
    center: str,
    q: Annotated[str, Query(max_length=100)] = "",
    viewbox: str | None = None,
) -> PlaceSuggestResponse:
    center_lon, center_lat = _parse_center(center)
    box = _parse_viewbox(viewbox)
    service = getattr(request.app.state, "service", None)
    if service is None:
        return PlaceSuggestResponse(suggestions=[])
    return PlaceSuggestResponse(
        suggestions=service.suggest_places(q, center_lon, center_lat, box)
    )


@app.post(
    "/api/meeting/solve",
    response_model=SolveResponse,
    dependencies=[SolveRateLimit, SolveSlot],
)
def meeting_solve(body: SolveRequest, service: Service, ip: SolveIp, request: Request):
    friends = [f.model_dump() for f in body.friends]
    result = (
        service.solve_fixed(friends, body.destination.model_dump())
        if body.destination is not None
        else service.solve(friends, body.objective, body.categories, client_ip=ip)
    )
    status = result.get("status") if isinstance(result, dict) else getattr(result, "status", None)
    if status == "ok":
        metrics: MetricsStore | None = getattr(request.app.state, "metrics", None)
        if metrics is not None:
            metrics.record("solve_ok", classify_mode(f["mode"] for f in friends), room=False)
    return result


@app.post(
    "/api/algorithm/dijkstra",
    response_model=RouteResponse,
    dependencies=[DijkstraRateLimit, SolveSlot],
)
def algorithm_dijkstra(body: RouteRequest, service: Service):
    return service.route(body.source.model_dump(), body.target.model_dump())


@app.post("/api/snap/check", response_model=SnapCheckResponse, dependencies=[SnapRateLimit])
def snap_check(body: SnapCheckRequest, service: Service):
    return {"points": service.check_points([p.model_dump() for p in body.points])}


@app.get("/api/runs/{run_id}/result", response_model=SolveOk | RouteOk, dependencies=[RunsRateLimit])
def run_result(run_id: str, service: Service):
    try:
        return service.result(run_id)
    except RunNotFoundError as exc:
        raise _not_found(exc) from None


@app.get("/api/runs/{run_id}/roads", dependencies=[RunsRateLimit])
def run_roads(run_id: str, service: Service) -> JSONResponse:
    # Large plain number arrays: skip response-model validation.
    try:
        return JSONResponse(service.roads(run_id))
    except RunNotFoundError as exc:
        raise _not_found(exc) from None


@app.get("/api/runs/{run_id}/playback", dependencies=[RunsRateLimit])
def run_playback(run_id: str, service: Service) -> JSONResponse:
    try:
        return JSONResponse(service.playback(run_id))
    except RunNotFoundError as exc:
        raise _not_found(exc) from None


def _bundle_response(service, request: Request, run_id: str, name: str) -> Response:
    """The bundle, gzipped (cached once per run) for clients that accept it: the files are
    tens of MB raw, and a slow link dropping that download showed up as 無法連線."""
    if "gzip" in request.headers.get("accept-encoding", "").lower():
        return Response(
            content=service.gzipped_bundle(run_id, name),
            media_type=BUNDLE_MEDIA_TYPE,
            headers={"Content-Encoding": "gzip", "Vary": "Accept-Encoding"},
        )
    build = service.roads_bundle if name == "roads.bin" else service.playback_bundle
    return Response(content=build(run_id), media_type=BUNDLE_MEDIA_TYPE, headers={"Vary": "Accept-Encoding"})


@app.get("/api/runs/{run_id}/roads.bin", dependencies=[RunsRateLimit])
def run_roads_bin(run_id: str, service: Service, request: Request) -> Response:
    try:
        return _bundle_response(service, request, run_id, "roads.bin")
    except RunNotFoundError as exc:
        raise _not_found(exc) from None


@app.get("/api/runs/{run_id}/playback.bin", dependencies=[RunsRateLimit])
def run_playback_bin(run_id: str, service: Service, request: Request) -> Response:
    try:
        return _bundle_response(service, request, run_id, "playback.bin")
    except RunNotFoundError as exc:
        raise _not_found(exc) from None


class GooglePlaceIdRequest(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    lat: float = Field(ge=-90, le=90, allow_inf_nan=False)
    lon: float = Field(ge=-180, le=180, allow_inf_nan=False)
    county: str | None = Field(default=None, max_length=40)
    district: str | None = Field(default=None, max_length=40)


class GooglePlaceIdResponse(BaseModel):
    google_place_id: str | None
    source: Literal["cache", "api", "miss", "unconfigured", "error"]


@app.post(
    "/api/places/google-id",
    response_model=GooglePlaceIdResponse,
    dependencies=[GoogleIdRateLimit],
)
async def resolve_google_place_id(
    req: GooglePlaceIdRequest,
    request: Request,
) -> GooglePlaceIdResponse:
    if not coverage.contains(req.lon, req.lat):
        raise HTTPException(status_code=422, detail=OFF_ISLAND_MESSAGE)
    resolver: GooglePlaceIdResolver = request.app.state.google_places
    result = await run_in_threadpool(
        resolver.resolve,
        name=req.name,
        lat=req.lat,
        lon=req.lon,
        county=req.county,
        district=req.district,
    )
    return GooglePlaceIdResponse(
        google_place_id=result.google_place_id,
        source=result.source,
    )


@app.get("/api/runs/{run_id}/events", response_model=EventsPage, dependencies=[RunsRateLimit])
def run_events(
    run_id: str,
    service: Service,
    friend_id: str,
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=MAX_EVENTS_LIMIT)] = 1000,
):
    try:
        return service.events(run_id, friend_id, offset, limit)
    except RunNotFoundError as exc:
        raise _not_found(exc) from None


class MetricsEventRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    event: EventName
    mode: TravelMode = "car"
    room: StrictBool = False


def _require_metrics_token(request: Request) -> None:
    expected = (os.environ.get("TRN_METRICS_TOKEN") or "").strip()
    if not expected:
        raise HTTPException(status_code=404, detail="Not Found")
    provided = ""
    auth = request.headers.get("authorization") or ""
    if auth.lower().startswith("bearer "):
        provided = auth[7:].strip()
    if not provided:
        provided = (request.headers.get("x-metrics-token") or "").strip()
    if not provided or not hmac.compare_digest(provided, expected):
        raise HTTPException(status_code=403, detail="Forbidden")


@app.post(
    "/api/metrics/event",
    status_code=204,
    dependencies=[MetricsRateLimit],
)
def record_metrics_event(body: MetricsEventRequest, request: Request) -> Response:
    metrics: MetricsStore | None = getattr(request.app.state, "metrics", None)
    if metrics is not None:
        metrics.record(body.event, body.mode, body.room)
    return Response(status_code=204)


@app.get("/api/metrics", dependencies=[Depends(_require_metrics_token)])
def get_metrics(request: Request) -> dict:
    metrics: MetricsStore | None = getattr(request.app.state, "metrics", None)
    if metrics is None:
        return MetricsStore().summary()
    return metrics.summary()
