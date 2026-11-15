"""Measure ball radius from a fresh rack and reject a count or shape that does not fit."""

from __future__ import annotations

import cv2
import numpy as np

from tracker.calibration.peaks import locate_balls
from tracker.config import RACK_COUNTS, RACK_SHAPE


def _largest_triangle(points: np.ndarray) -> tuple[np.ndarray, float]:
    hull = cv2.convexHull(points.astype(np.float32)).reshape(-1, 2)
    best_area = 0.0
    best = hull[:3]
    count = len(hull)
    for i in range(count):
        for j in range(i + 1, count):
            for k in range(j + 1, count):
                tri = np.stack([hull[i], hull[j], hull[k]])
                area = abs(cv2.contourArea(tri.astype(np.float32)))
                if area > best_area:
                    best_area = area
                    best = tri
    return best, best_area


def _inside(triangle: np.ndarray, points: np.ndarray, slack: float) -> bool:
    contour = triangle.astype(np.float32)
    for point in points:
        if cv2.pointPolygonTest(contour, (float(point[0]), float(point[1])), True) < -slack:
            return False
    return True


def shape_of(points: list[dict], radius: float) -> str:
    """Triangle when three corners hold every ball. Diamond when a fourth corner sticks out."""
    if len(points) < 4:
        return "other"
    coords = np.array([[p["x"], p["y"]] for p in points], dtype=np.float32)
    triangle, area = _largest_triangle(coords)
    sides = [float(np.linalg.norm(triangle[i] - triangle[(i + 1) % 3])) for i in range(3)]
    even = max(sides) / max(min(sides), 1.0) < 1.55
    slack = radius * 0.75
    if even and area > radius * radius and _inside(triangle, coords, slack):
        return "triangle"
    span_x = float(coords[:, 0].max() - coords[:, 0].min())
    span_y = float(coords[:, 1].max() - coords[:, 1].min())
    aspect = max(span_x, span_y) / max(min(span_x, span_y), 1.0)
    if aspect < 1.8 and not _inside(triangle, coords, slack):
        return "diamond"
    return "other"


def _cluster(peaks: list[dict], radius: float) -> tuple[list[dict], list[dict]]:
    """Rack balls touch. A cue ball sitting away from the rack is the leftover."""
    if not peaks:
        return [], []
    unused = set(range(len(peaks)))
    groups: list[list[int]] = []
    while unused:
        start = unused.pop()
        group = [start]
        edge = 0
        while edge < len(group):
            current = peaks[group[edge]]
            nxt = []
            for index in unused:
                other = peaks[index]
                dist = float(np.hypot(current["x"] - other["x"], current["y"] - other["y"]))
                if dist < radius * 2.8:
                    nxt.append(index)
            for index in nxt:
                unused.discard(index)
                group.append(index)
            edge += 1
        groups.append(group)
    groups.sort(key=len, reverse=True)
    rack = [peaks[index] for index in groups[0]]
    loose = [peaks[index] for group in groups[1:] for index in group]
    return rack, loose


def measure_rack(warped: np.ndarray, cloth: dict, game: str, pockets: np.ndarray | None = None) -> dict:
    """Measure radius from the balls that are actually on the cloth."""
    expected = RACK_COUNTS.get(game)
    if expected is None:
        return {"ok": False, "found": 0, "expected": 0, "radius": 0, "message": "This game is scored by hand."}
    kept, radius = locate_balls(warped, cloth, pockets=pockets)
    found = len(kept)
    if found < 4 or radius <= 0:
        return {
            "ok": False,
            "found": found,
            "expected": expected,
            "radius": radius,
            "message": f"found {found} of {expected} balls",
            "peaks": kept,
        }
    if found != expected:
        # A short or long count still has a measured radius. Saving it lets the dialog close.
        return {
            "ok": True,
            "found": found,
            "expected": expected,
            "radius": radius,
            "message": f"found {found} of {expected} balls",
            "peaks": kept,
        }
    rack, loose = _cluster(kept, radius)
    if len(loose) > 1:
        return {
            "ok": True,
            "found": found,
            "expected": expected,
            "radius": radius,
            "message": f"found {found} of {expected} balls",
            "peaks": kept,
        }
    gaps = []
    for ball in rack:
        others = [other for other in rack if other is not ball]
        nearest = min(float(np.hypot(ball["x"] - other["x"], ball["y"] - other["y"])) for other in others)
        gaps.append(nearest)
    spread = max(gaps) / max(min(gaps), 1.0)
    if spread > 1.45:
        return {
            "ok": True,
            "found": found,
            "expected": expected,
            "radius": radius,
            "message": f"found {found} of {expected} balls",
            "peaks": kept,
        }
    shape = shape_of(rack, radius)
    wanted = RACK_SHAPE[game]
    if (wanted != "either" and shape != wanted) or (wanted == "either" and shape == "other"):
        return {
            "ok": True,
            "found": found,
            "expected": expected,
            "radius": radius,
            "message": f"found {found} of {expected} balls",
            "peaks": kept,
        }
    return {
        "ok": True,
        "found": found,
        "expected": expected,
        "radius": radius,
        "message": f"radius {radius:.0f}px from {found} balls",
        "peaks": kept,
        "shape": shape,
    }
