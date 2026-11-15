"""Compare a clear still table with the last clear still table.

A shot starts when the cue ball moves. Picking it up, or a small nudge, does
not. Nothing is proposed while a person is over the cloth.
"""

from __future__ import annotations

import numpy as np

from tracker.config import CUE_SPEED_FACTOR, POCKET_REACH_FACTOR, STILL_FRAMES
from tracker.schema import proposal


def _same_table(left: dict, right: dict) -> bool:
    cue_left = left.get("cue") is not None
    cue_right = right.get("cue") is not None
    return set(left["balls"]) == set(right["balls"]) and cue_left == cue_right


def _speed(track: dict) -> float:
    return float(np.hypot(track.get("vx", 0.0), track.get("vy", 0.0)))


def _near_pocket(track: dict, pockets: np.ndarray, reach: float) -> bool:
    if pockets is None or len(pockets) == 0:
        return False
    point = np.array([track["x"], track["y"]], dtype=np.float32)
    return float(np.min(np.linalg.norm(pockets - point, axis=1))) <= reach


class ShotLifecycle:
    def __init__(self, still_frames: int = STILL_FRAMES) -> None:
        self.still_frames = still_frames
        self.phase = "IDLE"
        self.good: dict | None = None
        self._previous_good: dict | None = None
        self._stable = 0
        self._occluded_for = 0
        self._consensus: list[dict] = []
        self._last_seen: dict[int, dict] = {}
        self.potted: set[int] = set()

    def reset(self) -> None:
        self.phase = "IDLE"
        self.good = None
        self._previous_good = None
        self._stable = 0
        self._occluded_for = 0
        self._consensus = []
        self._last_seen = {}
        self.potted = set()

    def note_undo(self) -> None:
        """The host undid the last confirm. Compare the next shot with the earlier view."""
        if self._previous_good is not None:
            self.good = self._previous_good
            self.potted = set(self._previous_good.get("potted") or [])
            self._previous_good = None
        self.phase = "IDLE"
        self._stable = 0

    def note_dismiss(self, settled: dict | None) -> None:
        """Keep the score, and treat the current view as the baseline."""
        if settled is not None:
            self.good = settled
        self.phase = "IDLE"
        self._stable = 0

    def step(self, tracks: list[dict], pockets: np.ndarray, occluded: bool, radius: float) -> list[dict]:
        cue = next((track for track in tracks if track.get("kind") == "cue"), None)
        cue_speed = _speed(cue) if cue else 0.0
        moving = cue_speed > radius * CUE_SPEED_FACTOR
        balls_moving = any(_speed(track) > radius * 0.35 for track in tracks)
        still = not moving and not balls_moving and not occluded

        if self.phase == "IDLE":
            if moving:
                self.phase = "SHOT"
                self._stable = 0
                self._occluded_for = 0
                self._consensus = []
                self._remember(tracks)
                return []
            if occluded:
                self._stable = 0
                return []
            if still:
                self._stable += 1
                if self._stable >= self.still_frames:
                    self.good = self._snapshot(tracks)
                    self._stable = self.still_frames
            else:
                self._stable = 0
            return []

        if occluded:
            self._occluded_for += 1
            self._stable = 0
            self._consensus = []
            self.phase = "SHOT"
            if self._occluded_for >= 40:
                self.phase = "IDLE"
                self._occluded_for = 0
                return [proposal("uncertain", confidence=0.4, detail="The view stayed blocked.")]
            return []

        self._occluded_for = 0
        self._remember(tracks)
        if moving or balls_moving:
            self.phase = "SHOT"
            self._stable = 0
            self._consensus = []
            return []

        self.phase = "SETTLING"
        snap = self._snapshot(tracks)
        if self._consensus and not _same_table(self._consensus[-1], snap):
            self._consensus = []
            self._stable = 0
        self._stable += 1
        self._consensus.append(snap)
        if self._stable < self.still_frames:
            return []
        settled = self._consensus[-1]
        self._consensus = []
        self._stable = 0
        self.phase = "IDLE"
        events = self._evaluate(settled, pockets, radius)
        if any(event["kind"] == "uncertain" for event in events):
            return events
        self._previous_good = self.good
        self.good = settled
        for event in events:
            if event["kind"] == "pot" and event.get("ball"):
                self.potted.add(int(event["ball"]))
            if event["kind"] == "respot" and event.get("ball") in self.potted:
                self.potted.discard(int(event["ball"]))
        return events

    def _remember(self, tracks: list[dict]) -> None:
        for track in tracks:
            if track.get("kind") == "ball" and track.get("ball"):
                self._last_seen[int(track["ball"])] = {"x": track["x"], "y": track["y"], "r": track["r"]}

    def _snapshot(self, tracks: list[dict]) -> dict:
        balls = {}
        cue = None
        for track in tracks:
            if track.get("kind") == "cue":
                cue = {"x": track["x"], "y": track["y"], "r": track["r"]}
            elif track.get("kind") == "ball" and track.get("ball"):
                balls[int(track["ball"])] = {"x": track["x"], "y": track["y"], "r": track["r"]}
        return {"balls": balls, "cue": cue, "potted": set(self.potted)}

    def _evaluate(self, settled: dict, pockets: np.ndarray, radius: float) -> list[dict]:
        if not self.good:
            return []
        before = self.good["balls"]
        after = settled["balls"]
        reach = radius * POCKET_REACH_FACTOR
        events = []
        for number, spot in before.items():
            if number in after:
                continue
            spot = self._last_seen.get(number, spot)
            if _near_pocket(spot, pockets, reach):
                events.append(proposal("pot", ball=number, confidence=0.8))
            else:
                events.append(proposal("off_table", ball=number, confidence=0.55, detail="Last seen away from a pocket."))
        for number in after:
            if number not in before:
                events.append(proposal("respot", ball=number, confidence=0.75))
        cue_before = self.good.get("cue")
        if cue_before and not settled.get("cue"):
            events.append(proposal("scratch", confidence=0.7))
        explained = len(after) + len(self.potted)
        explained += sum(1 for event in events if event["kind"] in ("pot", "off_table"))
        explained -= sum(1 for event in events if event["kind"] == "respot")
        starting = len(before) + len(self.potted)
        if explained != starting:
            return [proposal("uncertain", confidence=0.3, detail="The ball count does not add up.")]
        return events
