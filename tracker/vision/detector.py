"""Find ball-sized circles on the flattened cloth. A later model can replace this."""

from __future__ import annotations

from typing import Protocol

from tracker.calibration.peaks import locate_balls


class Detector(Protocol):
    def find(self, warped: np.ndarray, cloth: dict, radius: float, pockets: np.ndarray | None = None) -> list[dict]:
        """Return centers whose radius is within tolerance of the measured ball."""


class CircleDetector:
    def find(self, warped: np.ndarray, cloth: dict, radius: float, pockets: np.ndarray | None = None) -> list[dict]:
        if radius <= 0:
            return []
        peaks, _radius = locate_balls(warped, cloth, radius=radius, limit=22, pockets=pockets)
        return peaks
