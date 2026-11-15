import numpy as np

from tracker.capture.obs_source import frame_is_blank


def test_a_flat_green_frame_is_blank():
    green = np.zeros((180, 320, 3), dtype=np.uint8)
    green[:] = (40, 180, 40)
    assert frame_is_blank(green)


def test_a_tiny_frame_is_blank():
    pixel = np.zeros((8, 8, 3), dtype=np.uint8)
    pixel[:] = (40, 180, 40)
    assert frame_is_blank(pixel)


def test_a_table_with_detail_is_kept():
    frame = np.zeros((180, 320, 3), dtype=np.uint8)
    frame[:] = (40, 120, 45)
    frame[20:80, 40:120] = (0, 0, 220)
    frame[90:150, 180:260] = (245, 245, 245)
    assert frame_is_blank(frame) is False
