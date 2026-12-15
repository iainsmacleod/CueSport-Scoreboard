"""One circle per ball, all of the measured radius.

A highlight or a number can put a second, smaller peak inside a ball.
A cushion can put a larger one around it. Neither is a ball.
"""

from __future__ import annotations

import cv2
import numpy as np

def _fill_round_holes(mask: np.ndarray) -> np.ndarray:
    """Fill the light number in a ball. Leave the long gap between two balls."""
    contours, hierarchy = cv2.findContours(mask, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE)
    if hierarchy is None:
        return mask
    filled = mask.copy()
    for index, contour in enumerate(contours):
        if hierarchy[0][index][3] < 0:
            continue
        area = float(cv2.contourArea(contour))
        perimeter = float(cv2.arcLength(contour, True))
        if area < 8 or perimeter <= 0:
            continue
        roundness = 4.0 * np.pi * area / (perimeter * perimeter)
        hole_radius = float(np.sqrt(area / np.pi))
        # The number on a dark ball is an irregular hole. The gap between two
        # balls opens onto the cloth, so it is not a hole.
        if roundness >= 0.2 and hole_radius <= 22:
            cv2.drawContours(filled, [contour], -1, 255, -1)
    return filled


def prepare_mask(mask: np.ndarray) -> np.ndarray:
    opened = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    return _fill_round_holes(opened)


def _local_maxima(dist: np.ndarray, floor: float) -> list[dict]:
    """Every local peak. A wide kernel hides the ball sitting between two others."""
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    peak = (dist >= cv2.dilate(dist, kernel) - 0.05) & (dist >= floor)
    ys, xs = np.where(peak)
    found = [{"x": float(x), "y": float(y), "r": float(dist[y, x])} for y, x in zip(ys, xs)]
    return _suppress(found, max(4.0, floor))


def _suppress(peaks: list[dict], separation: float) -> list[dict]:
    ordered = sorted(peaks, key=lambda peak: -peak["r"])
    kept: list[dict] = []
    for peak in ordered:
        if any(np.hypot(peak["x"] - other["x"], peak["y"] - other["y"]) < separation for other in kept):
            continue
        kept.append(peak)
    return kept


def _consensus_radius(peaks: list[dict]) -> float:
    """Median of the larger peaks. Speckle is smaller than a ball and pulls a plain median down."""
    radii = sorted(peak["r"] for peak in peaks if peak["r"] >= 6)
    if not radii:
        return 0.0
    upper = radii[len(radii) // 2 :]
    return float(np.median(upper))


def find_peaks(mask: np.ndarray, radius: float | None = None, limit: int = 22) -> tuple[list[dict], float]:
    """Return ball centers and the one radius they share."""
    if mask is None or int(mask.max()) == 0:
        return [], 0.0
    cleaned = prepare_mask(mask)
    dist = cv2.distanceTransform(cleaned, cv2.DIST_L2, 5)
    rough = _local_maxima(dist, 4.0)
    if radius is None or radius <= 0:
        radius = _consensus_radius(rough)
        if radius <= 0:
            return [], 0.0
    # A shaded ball's mask is smaller than a bright one's. Both are still one ball.
    # Neighbors sit about two radii apart, so the gap that counts as "the same ball"
    # has to stay under that.
    low = radius * 0.45
    high = radius * 1.40
    sized = [peak for peak in rough if low <= peak["r"] <= high]
    kept = _suppress(sized, radius * 1.35)[:limit]
    uniform = [{"x": peak["x"], "y": peak["y"], "r": float(radius)} for peak in kept]
    return uniform, float(radius)


def _core_against_ring(dist: np.ndarray, x: float, y: float, radius: float) -> tuple[float, float]:
    """Color distance at the center, and on the rim just inside the circle."""
    height, width = dist.shape[:2]
    yy, xx = np.ogrid[:height, :width]
    core = (xx - x) ** 2 + (yy - y) ** 2 <= (radius * 0.45) ** 2
    ring = ((xx - x) ** 2 + (yy - y) ** 2 <= (radius * 1.15) ** 2) & (
        (xx - x) ** 2 + (yy - y) ** 2 >= (radius * 0.9) ** 2
    )
    if int(core.sum()) < 5 or int(ring.sum()) < 5:
        return 0.0, 1.0
    return float(np.median(dist[core])), float(np.median(dist[ring]))


def _pocket_points(width: int, height: int) -> list[tuple[float, float]]:
    """Corners, plus the middle of each long rail. That is where the six pockets sit."""
    corners = [(0.0, 0.0), (width - 1.0, 0.0), (width - 1.0, height - 1.0), (0.0, height - 1.0)]
    if width >= height:
        sides = [(width / 2.0, 0.0), (width / 2.0, height - 1.0)]
    else:
        sides = [(0.0, height / 2.0), (width - 1.0, height / 2.0)]
    return corners + sides


def _cloth_limits(warped: np.ndarray, cloth: dict, radius: float) -> tuple[float, float, float, float] | None:
    """The gray playing surface, pulled in so the pockets and the wood rail fall outside."""
    color = np.array([cloth["b"], cloth["g"], cloth["r"]], dtype=np.float32)
    dist = np.linalg.norm(warped.astype(np.float32) - color, axis=2)
    ys, xs = np.where(dist < 46)
    if len(xs) < 200:
        return None
    x0, x1 = (float(v) for v in np.percentile(xs, [1, 99]))
    y0, y1 = (float(v) for v in np.percentile(ys, [1, 99]))
    pad = max(4.0, radius * 0.45)
    return x0 + pad, y0 + pad, x1 - pad, y1 - pad


def _off_cloth(x: float, y: float, limits: tuple[float, float, float, float] | None) -> bool:
    if limits is None:
        return False
    x0, y0, x1, y1 = limits
    return x < x0 or y < y0 or x > x1 or y > y1


def _on_pocket_or_rail(x: float, y: float, width: int, height: int, radius: float) -> bool:
    """A ball rests on the cloth. The pockets and the cushion are the frame of that cloth."""
    if min(x, y, width - 1.0 - x, height - 1.0 - y) < radius * 0.45:
        return True
    reach = radius * 1.7
    return any(np.hypot(x - px, y - py) < reach for px, py in _pocket_points(width, height))


def _is_shadow(warped: np.ndarray, x: float, y: float, radius: float, cloth: dict) -> bool:
    """The cue's shadow, or the pale wood rail. The cue ball is brighter. The 8 is darker."""
    reach = max(2, int(round(radius * 0.45)))
    x0, y0 = int(round(x)), int(round(y))
    patch = warped[max(0, y0 - reach):y0 + reach + 1, max(0, x0 - reach):x0 + reach + 1]
    if patch.size == 0:
        return False
    hsv = cv2.cvtColor(patch, cv2.COLOR_BGR2HSV)
    saturation = float(np.median(hsv[:, :, 1]))
    value = float(np.median(hsv[:, :, 2]))
    color = np.array([cloth["b"], cloth["g"], cloth["r"]], dtype=np.float32)
    core = float(np.median(np.linalg.norm(patch.astype(np.float32) - color, axis=2)))
    if saturation >= 48 or value >= 175:
        return False
    if value <= 40 and core >= 75:
        return False
    if core < 55:
        return True
    # A darker shadow is still soft. The 8 is darker than that and has a harder edge.
    return saturation < 32 and value < 150 and _edge_strength(warped, x, y, radius) < 40


def _edge_strength(warped: np.ndarray, x: float, y: float, radius: float) -> float:
    """How sharp the rim is. A ball steps. A shadow fades."""
    pad = int(round(radius * 1.4)) + 2
    x0, y0 = int(round(x)), int(round(y))
    patch = warped[max(0, y0 - pad):y0 + pad + 1, max(0, x0 - pad):x0 + pad + 1]
    if patch.size == 0:
        return 0.0
    gray = cv2.cvtColor(patch, cv2.COLOR_BGR2GRAY)
    mag = cv2.magnitude(
        cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3),
        cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3),
    )
    cy, cx = y0 - max(0, y0 - pad), x0 - max(0, x0 - pad)
    yy, xx = np.ogrid[:mag.shape[0], :mag.shape[1]]
    rr = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
    ring = np.abs(rr - radius) <= 1.6
    if int(ring.sum()) < 5:
        return 0.0
    return float(np.percentile(mag[ring], 75))


def _erase_strokes(mask: np.ndarray, radius: float) -> np.ndarray:
    """The triangle rack is a thin rail. A ball is round and at least a ball wide."""
    contours, _hierarchy = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    erased = mask.copy()
    for contour in contours:
        if len(contour) < 5:
            continue
        _center, size, _angle = cv2.minAreaRect(contour)
        minor, major = sorted((float(size[0]), float(size[1])))
        if major < radius * 1.6 or minor <= 0:
            continue
        if major / minor >= 2.4 and minor < radius * 1.2:
            cv2.drawContours(erased, [contour], -1, 0, -1)
    return erased


def _ring_median(dist: np.ndarray, x: float, y: float, radius: float) -> float:
    height, width = dist.shape[:2]
    angles = np.linspace(0, 2 * np.pi, 36, endpoint=False)
    xs = np.clip(np.rint(x + np.cos(angles) * radius).astype(int), 0, width - 1)
    ys = np.clip(np.rint(y + np.sin(angles) * radius).astype(int), 0, height - 1)
    return float(np.median(dist[ys, xs]))


def _visible_radius(dist: np.ndarray, peaks: list[dict], guess: float) -> float:
    """The mask core is the bright middle. The ball ends where the cloth starts."""
    found: list[float] = []
    for peak in peaks:
        last = None
        reached_cloth = False
        for radius in np.linspace(max(3.0, guess * 0.45), guess * 2.3, 18):
            if _ring_median(dist, peak["x"], peak["y"], float(radius)) > 30:
                last = float(radius)
            else:
                reached_cloth = True
                break
        if reached_cloth and last is not None:
            found.append(last)
    if not found:
        return float(guess)
    found.sort()
    return float(np.median(found[len(found) // 2 :]))


def _core_filled(mask: np.ndarray, x: float, y: float, radius: float) -> bool:
    """A ball covers its middle. A triangle rail only crosses the circle."""
    reach = max(2, int(round(radius * 0.5)))
    x0, y0 = int(round(x)), int(round(y))
    patch = mask[max(0, y0 - reach):y0 + reach + 1, max(0, x0 - reach):x0 + reach + 1]
    if patch.size == 0:
        return False
    return float(np.mean(patch > 0)) >= 0.5


def _near_marked_pocket(x: float, y: float, pockets: np.ndarray | None, radius: float) -> bool:
    """The pocket marker sits on the hole. A circle there is the pocket, not a ball."""
    if pockets is None or len(pockets) == 0 or radius <= 0:
        return False
    reach = radius * 2.6
    points = np.asarray(pockets, dtype=np.float32).reshape(-1, 2)
    return any(float(np.hypot(x - px, y - py)) < reach for px, py in points)


def locate_balls(
    warped: np.ndarray,
    cloth: dict,
    radius: float | None = None,
    limit: int = 22,
    pockets: np.ndarray | None = None,
) -> tuple[list[dict], float]:
    """Balls from the cloth mask, plus circles the mask missed.

    A dark ball on gray felt barely clears the color threshold, so its mask
    falls apart. The circle of its edge is still there. Pockets sit on the
    rails, and the cue ball's shadow is gray rather than white or black.
    """
    from tracker.calibration.table import cloth_mask

    mask = cloth_mask(warped, cloth)
    height, width = mask.shape[:2]
    if radius is None or radius <= 0:
        rough = _local_maxima(cv2.distanceTransform(prepare_mask(mask), cv2.DIST_L2, 5), 6.0)
        guess = _consensus_radius(rough) or 10.0
        interior = [
            peak
            for peak in rough
            if not _on_pocket_or_rail(peak["x"], peak["y"], width, height, guess)
            and not _near_marked_pocket(peak["x"], peak["y"], pockets, guess)
        ]
        radius = _consensus_radius(interior) or guess
    if radius <= 0:
        return [], 0.0
    mask = _erase_strokes(mask, radius)
    cloth_limits = _cloth_limits(warped, cloth, radius)
    band = max(3, int(round(radius * 1.0)))
    playing = mask.copy()
    playing[:band, :] = 0
    playing[-band:, :] = 0
    playing[:, :band] = 0
    playing[:, -band:] = 0
    for px, py in _pocket_points(width, height):
        cv2.circle(playing, (int(round(px)), int(round(py))), int(round(radius * 1.7)), 0, -1)
    peaks, radius = find_peaks(playing, radius=radius, limit=limit)
    if radius <= 0:
        return [], 0.0
    color = np.array([cloth["b"], cloth["g"], cloth["r"]], dtype=np.float32)
    dist = np.linalg.norm(warped.astype(np.float32) - color, axis=2)
    radius = _visible_radius(dist, peaks, radius)
    peaks = [{"x": peak["x"], "y": peak["y"], "r": float(radius)} for peak in peaks]
    peaks = _suppress(peaks, radius * 1.35)
    # Luminance hides a green ball on gray felt. Distance from the cloth does not.
    gray = cv2.GaussianBlur(np.clip(dist, 0, 255).astype(np.uint8), (5, 5), 0)
    found = cv2.HoughCircles(
        gray,
        cv2.HOUGH_GRADIENT,
        dp=1.2,
        minDist=float(radius * 1.5),
        param1=60,
        param2=12,
        minRadius=max(4, int(round(radius * 0.75))),
        maxRadius=max(5, int(round(radius * 1.25))),
    )
    extra: list[dict] = []
    if found is not None:
        for x, y, _found_radius in found[0]:
            if _off_cloth(float(x), float(y), cloth_limits):
                continue
            if _on_pocket_or_rail(float(x), float(y), width, height, radius):
                continue
            if _near_marked_pocket(float(x), float(y), pockets, radius):
                continue
            if any(np.hypot(x - peak["x"], y - peak["y"]) < radius * 1.35 for peak in peaks + extra):
                continue
            if not _core_filled(playing, float(x), float(y), radius):
                continue
            core, ring = _core_against_ring(dist, float(x), float(y), radius)
            # Plain cloth, or a hole whose rim is the balls around it.
            if core < 28 or (core < 42 and core < ring * 0.5):
                continue
            if _is_shadow(warped, float(x), float(y), radius, cloth):
                continue
            extra.append({"x": float(x), "y": float(y), "r": float(radius)})
            if len(peaks) + len(extra) >= limit:
                break
    kept = [
        peak
        for peak in peaks
        if not _is_shadow(warped, peak["x"], peak["y"], radius, cloth)
        and not _off_cloth(peak["x"], peak["y"], cloth_limits)
        and not _near_marked_pocket(peak["x"], peak["y"], pockets, radius)
        and _core_filled(playing, peak["x"], peak["y"], radius)
    ]
    kept = _dark_disks(warped, dist, cloth, kept, radius, limit, cloth_limits, pockets)
    kept = _colored_disks(warped, dist, cloth, kept, radius, limit, cloth_limits, pockets)
    return kept[:limit], float(radius)


def _dark_disks(
    warped: np.ndarray,
    dist: np.ndarray,
    cloth: dict,
    peaks: list[dict],
    radius: float,
    limit: int,
    cloth_limits: tuple[float, float, float, float] | None,
    pockets: np.ndarray | None,
) -> list[dict]:
    """The 8 sits close to gray felt, so the normal mask keeps only a sliver of it.

    A looser mask on the gray pixels fills that disk. A shadow fills less of it.
    """
    hsv = cv2.cvtColor(warped, cv2.COLOR_BGR2HSV)
    loose = prepare_mask(((dist > 22) & (hsv[:, :, 1] < 45)).astype(np.uint8) * 255)
    height, width = loose.shape[:2]
    band = max(3, int(round(radius)))
    loose[:band, :] = 0
    loose[-band:, :] = 0
    loose[:, :band] = 0
    loose[:, -band:] = 0
    for px, py in _pocket_points(width, height):
        cv2.circle(loose, (int(round(px)), int(round(py))), int(round(radius * 1.7)), 0, -1)
    found, _radius = find_peaks(loose, radius=radius, limit=limit)
    if not found:
        return peaks
    reach = cv2.distanceTransform(loose, cv2.DIST_L2, 5)
    floor = radius * 0.78
    added: list[dict] = []
    for peak in found:
        x, y = int(round(peak["x"])), int(round(peak["y"]))
        if y < 0 or x < 0 or y >= height or x >= width or reach[y, x] < floor:
            continue
        if _off_cloth(peak["x"], peak["y"], cloth_limits):
            continue
        if _on_pocket_or_rail(peak["x"], peak["y"], width, height, radius):
            continue
        if _near_marked_pocket(peak["x"], peak["y"], pockets, radius):
            continue
        if any(np.hypot(peak["x"] - other["x"], peak["y"] - other["y"]) < radius * 1.35 for other in peaks + added):
            continue
        if _is_shadow(warped, peak["x"], peak["y"], radius, cloth):
            continue
        added.append({"x": peak["x"], "y": peak["y"], "r": float(radius)})
        if len(peaks) + len(added) >= limit:
            break
    return peaks + added


def _colored_disks(
    warped: np.ndarray,
    dist: np.ndarray,
    cloth: dict,
    peaks: list[dict],
    radius: float,
    limit: int,
    cloth_limits: tuple[float, float, float, float] | None,
    pockets: np.ndarray | None,
) -> list[dict]:
    """A muted colored ball, such as the purple 4, can sit almost on the felt.

    Its center is still saturated, so a mask of the colored pixels fills the
    core even when the color distance never clears the cloth mask.
    """
    hsv = cv2.cvtColor(warped, cv2.COLOR_BGR2HSV)
    loose = prepare_mask(((dist > 18) & (hsv[:, :, 1] >= 48)).astype(np.uint8) * 255)
    height, width = loose.shape[:2]
    band = max(3, int(round(radius)))
    loose[:band, :] = 0
    loose[-band:, :] = 0
    loose[:, :band] = 0
    loose[:, -band:] = 0
    for px, py in _pocket_points(width, height):
        cv2.circle(loose, (int(round(px)), int(round(py))), int(round(radius * 1.7)), 0, -1)
    found, _radius = find_peaks(loose, radius=radius, limit=limit)
    if not found:
        return peaks
    reach = cv2.distanceTransform(loose, cv2.DIST_L2, 5)
    # The core is smaller than the ball, because the rim fades into the felt.
    floor = radius * 0.50
    added: list[dict] = []
    for peak in found:
        x, y = int(round(peak["x"])), int(round(peak["y"]))
        if y < 0 or x < 0 or y >= height or x >= width or reach[y, x] < floor:
            continue
        if _off_cloth(peak["x"], peak["y"], cloth_limits):
            continue
        if _on_pocket_or_rail(peak["x"], peak["y"], width, height, radius):
            continue
        if _near_marked_pocket(peak["x"], peak["y"], pockets, radius):
            continue
        if any(np.hypot(peak["x"] - other["x"], peak["y"] - other["y"]) < radius * 1.35 for other in peaks + added):
            continue
        if _is_shadow(warped, peak["x"], peak["y"], radius, cloth):
            continue
        added.append({"x": peak["x"], "y": peak["y"], "r": float(radius)})
        if len(peaks) + len(added) >= limit:
            break
    return peaks + added
