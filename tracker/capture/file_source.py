"""Read a still image or a video file. Tests and recorded clips use this."""

from __future__ import annotations

from pathlib import Path

import cv2
import numpy as np


class FileSource:
    def __init__(self, path: str) -> None:
        self.path = str(path)
        suffix = Path(self.path).suffix.lower()
        self._still = suffix in {".jpg", ".jpeg", ".png", ".bmp", ".webp"}
        self._frame = cv2.imread(self.path) if self._still else None
        self._cap = None if self._still else cv2.VideoCapture(self.path)

    def read(self) -> np.ndarray | None:
        if self._still:
            return None if self._frame is None else self._frame.copy()
        if self._cap is None:
            return None
        ok, frame = self._cap.read()
        if not ok:
            self._cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
            ok, frame = self._cap.read()
        return frame if ok else None

    def close(self) -> None:
        if self._cap is not None:
            self._cap.release()
