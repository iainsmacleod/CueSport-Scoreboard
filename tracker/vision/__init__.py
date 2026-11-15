"""Detector interface, color naming, and identity tracking."""

from tracker.vision.detector import CircleDetector, Detector
from tracker.vision.identity import classify_ball
from tracker.vision.tracks import IdentityTracker

__all__ = ["CircleDetector", "Detector", "IdentityTracker", "classify_ball"]
