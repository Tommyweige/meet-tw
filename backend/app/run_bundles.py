"""Internal builders and encoders for per-run ``roads`` and ``playback`` bundles.

Debug JSON endpoints (``roads_payload`` / ``playback_payload``) and compact v2 array
bundles (``encode_roads_bundle`` / ``app.runcodec.encode_playback``) share the same node and
edge indices defined by ``app.service._RunIndex``.
"""

from __future__ import annotations

import gzip

import numpy as np
import shapely

from app.runcodec import encode_roads

COORD_DECIMALS = 6

# Playback per-friend fields: scalar meta, then arrays with their bundle dtype.
PLAYBACK_META = ("friendId", "color", "stepCount")
PLAYBACK_ARRAYS = {
    "settleNode": np.int32,
    "settleStep": np.int32,
    "settleDist": np.float32,
    "settlePredEdge": np.int32,
    "discoverNode": np.int32,
    "discoverStep": np.int32,
}


def roads_arrays(graph, region, overlay, index) -> dict[str, np.ndarray]:
    """Build numpy arrays for the run's road subgraph and overlay virtual nodes."""
    virt = [overlay.virtual_nodes[int(v)] for v in index.virtual_ids]
    mask = region.node_mask
    lon = np.concatenate([graph.lon[mask], np.array([v[0] for v in virt], dtype=np.float64)])
    lat = np.concatenate([graph.lat[mask], np.array([v[1] for v in virt], dtype=np.float64)])

    kept = index.kept_edge_ids
    added = index.added_edges
    geoms = (
        np.concatenate(
            [
                graph.edge_geoms[kept],
                np.array([e["geometry"] for e in added], dtype=object),
            ]
        )
        if added
        else graph.edge_geoms[kept]
    )
    counts = shapely.get_num_coordinates(geoms)
    offsets = np.concatenate([[0], np.cumsum(counts)]).astype(np.int64)
    coords = shapely.get_coordinates(geoms).ravel()

    return {
        "lon": lon,
        "lat": lat,
        "from_index": index.edge_from_index,
        "to_index": index.edge_to_index,
        "coord_offsets": offsets,
        "coords": coords,
    }


def roads_payload(
    graph, region, overlay, index, coord_decimals: int = COORD_DECIMALS
) -> dict:
    """Build the JSON debug representation of a run's road graph."""
    arrays = roads_arrays(graph, region, overlay, index)

    def rounded(values: np.ndarray) -> list[float]:
        return np.round(values, coord_decimals).tolist()

    return {
        "nodes": {"lon": rounded(arrays["lon"]), "lat": rounded(arrays["lat"])},
        "edges": {
            "from_index": arrays["from_index"].tolist(),
            "to_index": arrays["to_index"].tolist(),
            "coord_offsets": arrays["coord_offsets"].tolist(),
            "coords": rounded(arrays["coords"]),
        },
    }


def encode_roads_bundle(graph, region, overlay, index) -> bytes:
    """Encode a run's road graph into the compact v2 binary bundle format."""
    arrays = roads_arrays(graph, region, overlay, index)
    return encode_roads(
        arrays["lon"],
        arrays["lat"],
        arrays["from_index"],
        arrays["to_index"],
        arrays["coord_offsets"],
        arrays["coords"],
    )


def playback_arrays(searches: dict, friend_colors: dict[str, str]) -> list[dict]:
    """Extract per-friend playback arrays; callers must hold the run lock."""
    out = []
    for fid, res in searches.items():
        n = res.visited_nodes
        out.append(
            {
                "friendId": fid,
                "color": friend_colors[fid],
                "stepCount": res.step_count,
                "settleNode": res.settle_pos,
                "settleStep": np.arange(1, n + 1, dtype=np.int64),
                "settleDist": res.settle_dist,
                "settlePredEdge": res.settle_edge,
                "discoverNode": res.discover_pos,
                "discoverStep": res.discover_step,
            }
        )
    return out


def playback_payload(arrays: list[dict]) -> dict:
    """Build the JSON debug representation of per-friend playback arrays."""
    return {
        "friends": [
            {
                **{k: friend[k] for k in friend if k in PLAYBACK_META},
                **{k: friend[k].tolist() for k in PLAYBACK_ARRAYS},
            }
            for friend in arrays
        ]
    }


def gzip_bundle(raw: bytes) -> bytes:
    """Deterministic gzip compression for cached binary bundles."""
    return gzip.compress(raw, compresslevel=3, mtime=0)
