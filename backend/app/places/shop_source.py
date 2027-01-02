"""Shop candidate sources behind a single ``ShopSource`` seam.

Both live Google Text Search (New) Pro places and the local OpenStreetMap cache
produce ``ShopCandidates`` frames ready for the shared ``rank_shops`` pipeline.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Literal, Protocol

import pandas as pd
import shapely

from app.places.build import snap_places_to_nodes
from app.places.google_text_search import GoogleProTextSearch

DEFAULT_GOOGLE_RADIUS_M = 3000.0
SNAP_BOX_PAD_DEG = 0.012


@dataclass(frozen=True)
class ShopQuery:
    """Region, road graph, meeting center, and categories for fetching shop candidates."""

    region: Any
    graph: Any
    center_lon: float
    center_lat: float
    categories: Sequence[str]
    client_ip: str | None = None


@dataclass(frozen=True)
class ShopCandidates:
    """Snapped shop candidate table tagged with its origin for ranking."""

    frame: pd.DataFrame
    source: Literal["osm", "google"]


class ShopSource(Protocol):
    """Port returning shop candidates for ``query``, or ``None`` to fall through."""

    def fetch(self, query: ShopQuery) -> ShopCandidates | None: ...


class GoogleShopSource:
    """Live Google Places Text Search (New) Pro adapter snapped onto region road nodes."""

    def __init__(
        self,
        search_client: GoogleProTextSearch,
        *,
        radius_m: float = DEFAULT_GOOGLE_RADIUS_M,
        snap_pad_deg: float = SNAP_BOX_PAD_DEG,
    ) -> None:
        self._search_client = search_client
        self._radius_m = radius_m
        self._snap_pad_deg = snap_pad_deg

    def fetch(self, query: ShopQuery) -> ShopCandidates | None:
        hits = self._search_client.search(
            list(query.categories),
            query.center_lon,
            query.center_lat,
            radius_m=self._radius_m,
            client_ip=query.client_ip,
        )
        if not hits:
            return None
        lons = [h.lon for h in hits]
        lats = [h.lat for h in hits]
        pad = self._snap_pad_deg
        g = query.graph
        box_mask = (
            query.region.node_mask
            & (g.lon >= min(lons) - pad)
            & (g.lon <= max(lons) + pad)
            & (g.lat >= min(lats) - pad)
            & (g.lat <= max(lats) + pad)
        )
        node_ids = g.node_id[box_mask]
        if len(node_ids) == 0:
            return None
        frame = pd.DataFrame(
            [
                {
                    "place_id": h.place_id,
                    "google_place_id": h.google_place_id,
                    "name": h.name,
                    "category": h.category,
                    "category_ids": h.category_id,
                    "lon": h.lon,
                    "lat": h.lat,
                }
                for h in hits
            ]
        )
        snapped = snap_places_to_nodes(frame, node_ids, g.lon[box_mask], g.lat[box_mask])
        return ShopCandidates(frame=snapped, source="google")


class OsmShopSource:
    """Local pre-snapped OpenStreetMap places adapter clipped to ``query.region.bbox``."""

    def __init__(self, places: pd.DataFrame) -> None:
        self._places = places

    def fetch(self, query: ShopQuery) -> ShopCandidates:
        lo_lon, lo_lat, hi_lon, hi_lat = (float(v) for v in query.region.bbox)
        hits = self._places.sindex.query(
            shapely.box(lo_lon, lo_lat, hi_lon, hi_lat), predicate="intersects"
        )
        subset = self._places.iloc[hits] if len(hits) else self._places.iloc[0:0]
        return ShopCandidates(frame=subset, source="osm")
