import cv2
import numpy as np

from tracker.calibration.rack import measure_rack
from tracker.calibration.table import cloth_sample, default_pockets, drift, homography, warp_table

CLOTH = (40, 120, 45)
CLOTH_DICT = {"r": 45, "g": 120, "b": 40}


def _table(width=640, height=360):
    frame = np.zeros((height, width, 3), dtype=np.uint8)
    frame[:] = (20, 20, 20)
    cv2.rectangle(frame, (40, 30), (600, 330), CLOTH, -1)
    return frame


def _corners():
    return [
        {"x": 40 / 640, "y": 30 / 360},
        {"x": 600 / 640, "y": 30 / 360},
        {"x": 600 / 640, "y": 330 / 360},
        {"x": 40 / 640, "y": 330 / 360},
    ]


def _paint_rack(frame, origin, radius, rows, step):
    points = []
    y = origin[1]
    for count in rows:
        x = origin[0] - (count - 1) * step / 2
        for _ in range(count):
            cv2.circle(frame, (int(x), int(y)), radius, (0, 0, 220), -1)
            points.append((x, y))
            x += step
        y += step * 0.866
    return points


def test_homography_maps_corners_to_the_rectangle():
    corners = _corners()
    matrix = homography(corners, 640, 360)
    src = np.float32([[40, 30], [600, 30], [600, 330], [40, 330]]).reshape(-1, 1, 2)
    mapped = cv2.perspectiveTransform(src, matrix).reshape(-1, 2)
    assert mapped[0][0] < 2 and mapped[0][1] < 2
    assert abs(mapped[1][0] - 800) < 2 and abs(mapped[2][1] - 400) < 2


def test_default_pockets_include_the_side_rails():
    pockets = default_pockets(_corners())
    assert len(pockets) == 6


def _flat():
    image = np.zeros((400, 800, 3), dtype=np.uint8)
    image[:] = CLOTH
    return image


def test_full_triangle_rack_measures_radius():
    warped = _flat()
    _paint_rack(warped, (400, 36), 8, [1, 2, 3, 4, 5], 18)
    cv2.circle(warped, (80, 300), 8, (245, 245, 245), -1)
    cloth = cloth_sample(warped)
    result = measure_rack(warped, cloth, "game1")
    assert result["ok"], result
    assert result["found"] == 16
    assert result["shape"] == "triangle"
    assert result["radius"] > 4


def test_short_rack_reports_the_count_and_can_close():
    warped = _flat()
    _paint_rack(warped, (400, 36), 8, [1, 2, 3, 4, 4], 18)
    result = measure_rack(warped, cloth_sample(warped), "game1")
    assert result["ok"] is True
    assert "found" in result["message"]
    assert result["expected"] == 16
    assert result["found"] != 16
    assert result["radius"] > 4


def test_drift_warns_when_the_cloth_is_gone():
    frame = _table()
    warped, _matrix = warp_table(frame, _corners())
    cloth = cloth_sample(warped)
    assert drift(warped, cloth) is False
    moved = np.zeros_like(frame)
    moved[:] = (180, 180, 180)
    other, _matrix = warp_table(moved, _corners())
    assert drift(other, cloth) is True
