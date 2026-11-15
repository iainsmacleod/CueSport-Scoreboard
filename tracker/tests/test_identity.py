import cv2
import numpy as np

from tracker.eval import identity_report
from tracker.vision.detector import CircleDetector
from tracker.vision.identity import classify_ball

CLOTH = {"r": 45, "g": 120, "b": 40}


def test_world_ball_identity_is_perfect_on_drawn_balls():
    report = identity_report()
    assert report["accuracy"] == 1.0, report


def test_a_mark_inside_a_ball_is_not_another_ball():
    image = np.zeros((200, 200, 3), dtype=np.uint8)
    image[:] = (40, 120, 45)
    cv2.circle(image, (100, 100), 24, (0, 0, 210), -1)
    cv2.circle(image, (100, 100), 7, (40, 120, 45), -1)
    from tracker.calibration.peaks import find_peaks
    from tracker.calibration.table import cloth_mask

    peaks, radius = find_peaks(cloth_mask(image, CLOTH))
    assert len(peaks) == 1
    assert radius > 12
    assert len({round(peak["r"], 2) for peak in peaks}) == 1


def test_circles_share_the_measured_radius():
    image = np.zeros((200, 400, 3), dtype=np.uint8)
    image[:] = (40, 120, 45)
    for center in ((80, 80), (180, 120), (300, 70)):
        cv2.circle(image, center, 16, (0, 180, 255), -1)
    cv2.circle(image, (40, 160), 6, (0, 0, 255), -1)
    found = CircleDetector().find(image, CLOTH, 16)
    assert len(found) == 3
    assert len({round(peak["r"], 2) for peak in found}) == 1


def test_neighbors_and_darker_balls_are_kept():
    image = np.zeros((160, 420, 3), dtype=np.uint8)
    image[:] = (40, 120, 45)
    centers = [(40, 80), (72, 80), (104, 80), (136, 80), (168, 80)]
    for center in centers:
        cv2.circle(image, center, 16, (0, 0, 210), -1)
    cv2.circle(image, (280, 80), 11, (40, 40, 40), -1)
    from tracker.calibration.peaks import find_peaks
    from tracker.calibration.table import cloth_mask

    peaks, _radius = find_peaks(cloth_mask(image, CLOTH))
    assert len(peaks) == 6


def test_dark_balls_on_gray_felt_are_found():
    """A ball close to the felt color still has a round edge."""
    image = np.zeros((220, 420, 3), dtype=np.uint8)
    image[:] = (90, 90, 90)
    cv2.circle(image, (70, 80), 16, (0, 0, 220), -1)
    cv2.circle(image, (190, 120), 16, (20, 20, 20), -1)
    cv2.circle(image, (320, 70), 16, (50, 120, 70), -1)
    from tracker.calibration.peaks import locate_balls

    peaks, _radius = locate_balls(image, {"r": 90, "g": 90, "b": 90})
    assert len(peaks) == 3


def test_pockets_and_the_cue_shadow_are_not_balls():
    image = np.zeros((300, 520, 3), dtype=np.uint8)
    image[:] = (98, 99, 96)
    cv2.circle(image, (8, 8), 16, (30, 30, 30), -1)
    cv2.circle(image, (260, 4), 14, (28, 28, 28), -1)
    cv2.circle(image, (400, 70), 14, (230, 235, 240), -1)
    cv2.circle(image, (368, 92), 13, (70, 72, 74), -1)
    cv2.circle(image, (120, 180), 14, (0, 0, 200), -1)
    from tracker.calibration.peaks import locate_balls

    peaks, _radius = locate_balls(image, {"r": 96, "g": 99, "b": 98})
    assert len(peaks) == 2
    assert any(peak["x"] > 370 for peak in peaks)
    assert any(peak["x"] < 160 for peak in peaks)


def test_a_circle_on_a_marked_pocket_is_not_a_ball():
    image = np.zeros((300, 500, 3), dtype=np.uint8)
    image[:] = (98, 99, 96)
    cv2.circle(image, (60, 50), 16, (25, 25, 25), -1)
    cv2.circle(image, (180, 160), 14, (0, 0, 210), -1)
    cv2.circle(image, (320, 150), 14, (240, 240, 240), -1)
    from tracker.calibration.peaks import locate_balls

    pockets = np.array([[60, 50], [480, 10], [10, 280], [490, 290], [250, 8], [250, 292]], dtype=np.float32)
    peaks, _radius = locate_balls(image, {"r": 96, "g": 99, "b": 98}, pockets=pockets)
    assert len(peaks) == 2
    assert all(np.hypot(peak["x"] - 60, peak["y"] - 50) > 30 for peak in peaks)


def test_a_gap_between_balls_is_not_a_ball():
    image = np.zeros((200, 200, 3), dtype=np.uint8)
    image[:] = (90, 90, 90)
    for center in ((70, 70), (130, 70), (70, 130), (130, 130)):
        cv2.circle(image, center, 16, (0, 0, 210), -1)
    from tracker.calibration.peaks import locate_balls

    peaks, _radius = locate_balls(image, {"r": 90, "g": 90, "b": 90})
    assert len(peaks) == 4


def test_circles_follow_the_measured_radius():
    image = np.zeros((200, 400, 3), dtype=np.uint8)
    image[:] = (40, 120, 45)
    for center in ((80, 80), (160, 120), (260, 70)):
        cv2.circle(image, center, 16, (0, 180, 255), -1)
    cv2.circle(image, (40, 40), 4, (0, 0, 255), -1)
    found = CircleDetector().find(image, CLOTH, 16)
    assert len(found) == 3


def test_cue_and_eight_are_special():
    white = np.zeros((60, 60, 3), dtype=np.uint8)
    cv2.circle(white, (30, 30), 24, (250, 250, 250), -1)
    black = np.zeros((60, 60, 3), dtype=np.uint8)
    cv2.circle(black, (30, 30), 24, (12, 12, 12), -1)
    assert classify_ball(white)["kind"] == "cue"
    assert classify_ball(black)["ball"] == 8
