"""A person over the cloth is a large patch that is not a ball and not the cue stick."""

from __future__ import annotations

import cv2
import numpy as np

from tracker.calibration.table import cloth_mask


def table_occluded(warped: np.ndarray, cloth: dict, blobs: list[dict], radius: float) -> bool:
    mask = cloth_mask(warped, cloth)
    for blob in blobs:
        cv2.circle(mask, (int(blob["x"]), int(blob["y"])), int(max(radius, blob["r"]) * 1.15), 0, -1)
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    ball_area = float(np.pi * radius * radius)
    for contour in contours:
        area = float(cv2.contourArea(contour))
        if area < ball_area * 2.5:
            continue
        _box, size, _angle = cv2.minAreaRect(contour)
        short = max(1.0, min(float(size[0]), float(size[1])))
        long = max(float(size[0]), float(size[1]))
        if long / short >= 4.0:
            continue
        return True
    return False
