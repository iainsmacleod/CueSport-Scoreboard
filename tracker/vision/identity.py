"""Name a World Ball from its hue and how much of the inner disk is white.

The cue ball is the white ball. The 8 is the black ball. A stripe is white plus
one color. The matching solid is that color alone.
"""

from __future__ import annotations

import cv2
import numpy as np

# OpenCV hue is 0-180. Solids, in ball-number order.
WORLD_HUE = (
    ("yellow", 1, 18, 38),
    ("orange", 5, 8, 18),
    ("red", 3, 0, 8),
    ("green", 6, 38, 96),
    ("blue", 2, 96, 124),
    ("purple", 4, 125, 160),
)


def _hue_number(hue: int, value: int) -> int | None:
    if value < 90 and hue < 15:
        return 7
    for _label, number, low, high in WORLD_HUE:
        if low <= hue < high:
            return number
    if hue >= 170:
        return 3
    return None


def classify_ball(bgr: np.ndarray) -> dict:
    """Classify one tight ball crop. Low confidence means the tracker should wait."""
    if bgr is None or bgr.size == 0:
        return {"kind": "unknown", "ball": None, "confidence": 0.0}
    hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)
    height, width = hsv.shape[:2]
    cy, cx = height // 2, width // 2
    reach = min(height, width) * 0.33
    yy, xx = np.ogrid[:height, :width]
    disk = (yy - cy) ** 2 + (xx - cx) ** 2 <= reach ** 2
    pixels = hsv[disk]
    if pixels.size == 0:
        return {"kind": "unknown", "ball": None, "confidence": 0.0}
    sat = pixels[:, 1].astype(np.int16)
    val = pixels[:, 2].astype(np.int16)
    pale = (val > 165) & (sat < 90)
    color = (sat >= 100) & (val > 50)
    dark = val < 75
    pale_frac = float(np.mean(pale))
    color_frac = float(np.mean(color))
    dark_frac = float(np.mean(dark))
    if dark_frac >= 0.55 and color_frac < 0.15:
        return {"kind": "ball", "ball": 8, "confidence": min(1.0, dark_frac)}
    if pale_frac >= 0.62 and color_frac < 0.12:
        return {"kind": "cue", "ball": None, "confidence": min(1.0, pale_frac)}
    if color_frac < 0.2:
        return {"kind": "unknown", "ball": None, "confidence": color_frac}
    colored = pixels[color]
    hue = int(np.median(colored[:, 0]))
    value = int(np.median(colored[:, 2]))
    base = _hue_number(hue, value)
    if base is None:
        return {"kind": "unknown", "ball": None, "confidence": 0.2}
    stripe = pale_frac >= 0.18
    number = base + (8 if stripe else 0)
    confidence = min(1.0, color_frac if not stripe else min(color_frac, pale_frac + 0.4))
    return {"kind": "ball", "ball": number, "confidence": confidence}
