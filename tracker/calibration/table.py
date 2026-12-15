"""Flatten the cloth to a 2:1 view and notice when the camera has moved."""

from __future__ import annotations

import cv2
import numpy as np

from tracker.config import WARP_H, WARP_W


def _points(items: list[dict], width: int, height: int) -> np.ndarray:
    return np.float32([[p["x"] * width, p["y"] * height] for p in items])


def homography(corners: list[dict], width: int, height: int) -> np.ndarray:
    """Map far-left, far-right, near-right, near-left onto a 2:1 rectangle."""
    src = _points(corners, width, height)
    dst = np.float32([[0, 0], [WARP_W, 0], [WARP_W, WARP_H], [0, WARP_H]])
    return cv2.getPerspectiveTransform(src, dst)


def warp_table(frame: np.ndarray, corners: list[dict]) -> tuple[np.ndarray, np.ndarray]:
    height, width = frame.shape[:2]
    matrix = homography(corners, width, height)
    warped = cv2.warpPerspective(frame, matrix, (WARP_W, WARP_H))
    return warped, matrix


def default_pockets(corners: list[dict]) -> list[dict]:
    """Six pockets from the cloth corners: four corners and the two side rails."""
    far_left, far_right, near_right, near_left = corners
    far_mid = {"x": (far_left["x"] + far_right["x"]) / 2, "y": (far_left["y"] + far_right["y"]) / 2}
    near_mid = {"x": (near_left["x"] + near_right["x"]) / 2, "y": (near_left["y"] + near_right["y"]) / 2}
    return [far_left, far_right, near_right, near_left, far_mid, near_mid]


def warp_pockets(pockets: list[dict], matrix: np.ndarray, width: int, height: int) -> np.ndarray:
    src = _points(pockets, width, height).reshape(-1, 1, 2)
    return cv2.perspectiveTransform(src, matrix).reshape(-1, 2)


def cloth_sample(warped: np.ndarray) -> dict[str, int]:
    """Median color of the middle of the flattened cloth."""
    height, width = warped.shape[:2]
    patch = warped[int(height * 0.35):int(height * 0.65), int(width * 0.35):int(width * 0.65)]
    median = np.median(patch.reshape(-1, 3), axis=0)
    blue, green, red = (int(channel) for channel in median)
    return {"r": red, "g": green, "b": blue}


def cloth_mask(warped: np.ndarray, cloth: dict, gap: float = 40.0) -> np.ndarray:
    color = np.array([cloth["b"], cloth["g"], cloth["r"]], dtype=np.float32)
    dist = np.linalg.norm(warped.astype(np.int16) - color.astype(np.int16), axis=2)
    mask = (dist > gap).astype(np.uint8) * 255
    # A wide open erases a dark ball, which is only a thin ring above the felt.
    return cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))


def drift(warped: np.ndarray, cloth: dict) -> bool:
    """True when the saved corners no longer sit on the cloth."""
    color = np.array([cloth["b"], cloth["g"], cloth["r"]], dtype=np.float32)
    dist = np.linalg.norm(warped.astype(np.int16) - color.astype(np.int16), axis=2)
    cloth_fraction = float(np.mean(dist < 70))
    height, width = warped.shape[:2]
    center = warped[int(height * 0.4):int(height * 0.6), int(width * 0.4):int(width * 0.6)]
    median = np.median(center.reshape(-1, 3), axis=0)
    shift = float(np.linalg.norm(median - color))
    return cloth_fraction < 0.55 or shift > 55
