"""One frame: flatten, find balls, name them, and decide whether a shot ended."""

from __future__ import annotations

import numpy as np

from tracker.calibration.table import drift, warp_pockets, warp_table
from tracker.config import GAME_BALL
from tracker.schema import sort_pots
from tracker.shots.lifecycle import ShotLifecycle
from tracker.vision.detector import CircleDetector, Detector
from tracker.vision.identity import classify_ball
from tracker.vision.occlusion import table_occluded
from tracker.vision.tracks import IdentityTracker


def crop_ball(warped: np.ndarray, blob: dict) -> np.ndarray:
    radius = max(4, int(blob["r"]))
    x0 = max(0, int(blob["x"]) - radius)
    y0 = max(0, int(blob["y"]) - radius)
    x1 = min(warped.shape[1], int(blob["x"]) + radius)
    y1 = min(warped.shape[0], int(blob["y"]) + radius)
    return warped[y0:y1, x0:x1]


class Pipeline:
    def __init__(self, detector: Detector | None = None) -> None:
        self.detector = detector or CircleDetector()
        self.tracker = IdentityTracker()
        self.shots = ShotLifecycle()

    def reset(self) -> None:
        self.tracker.reset()
        self.shots.reset()

    def step(self, frame: np.ndarray, profile: dict) -> dict:
        corners = profile.get("corners") or []
        cloth = profile.get("cloth") or {}
        radius = float(profile.get("radius") or 0)
        if len(corners) != 4 or not cloth or radius <= 0:
            return {"proposals": [], "drift": False, "balls": []}
        warped, matrix = warp_table(frame, corners)
        if drift(warped, cloth):
            return {"proposals": [], "drift": True, "balls": []}
        pockets = np.zeros((0, 2), dtype=np.float32)
        if profile.get("pockets"):
            pockets = warp_pockets(profile["pockets"], matrix, frame.shape[1], frame.shape[0])
        blobs = self.detector.find(warped, cloth, radius, pockets)
        named = []
        for blob in blobs:
            name = classify_ball(crop_ball(warped, blob))
            named.append({**blob, "name": name})
        tracks = self.tracker.update(named)
        occluded = table_occluded(warped, cloth, blobs, radius)
        events = self.shots.step(tracks, pockets, occluded, radius)
        game_ball = GAME_BALL.get(profile.get("game") or "")
        events = sort_pots(events, game_ball)
        visible = []
        for track in tracks:
            if track.get("kind") == "ball" and track.get("ball"):
                visible.append(int(track["ball"]))
        return {
            "proposals": events,
            "drift": False,
            "balls": sorted(visible),
            "seen": len(blobs),
            "cue": any(track.get("kind") == "cue" for track in tracks),
            "occluded": occluded,
        }
