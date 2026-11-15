"""One JPEG snapshot of a named OBS input. The size is whatever OBS sends.

An NDI input that is not already showing often returns one solid green frame.
That frame is the empty texture, not the camera, so it is discarded.
"""

from __future__ import annotations

import base64
import time

import cv2
import numpy as np


def frame_is_blank(frame: np.ndarray | None) -> bool:
    """True for a missing, tiny, or flat frame. A real table is none of those."""
    if frame is None or frame.ndim != 3:
        return True
    height, width = frame.shape[:2]
    if width < 64 or height < 64:
        return True
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    return float(gray.std()) < 4.0


def _decode_image_data(response) -> np.ndarray | None:
    data = ""
    if isinstance(response, dict):
        data = response.get("imageData") or response.get("image_data") or ""
    else:
        data = getattr(response, "image_data", None) or getattr(response, "imageData", "") or ""
    if isinstance(data, str) and data.startswith("data:"):
        data = data.split(",", 1)[1]
    if not data:
        return None
    raw = base64.b64decode(data)
    return cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR)


def screenshot(client, source_name: str) -> np.ndarray | None:
    response = client.send(
        "GetSourceScreenshot",
        {"sourceName": source_name, "imageFormat": "jpg", "imageCompressionQuality": 80},
        raw=True,
    )
    return _decode_image_data(response)


def read_source_frame(client, source_name: str, attempts: int = 6, pause: float = 0.3) -> tuple[np.ndarray | None, str]:
    """Wake the source, then keep the first snapshot that actually has a picture."""
    last_error = ""
    for attempt in range(attempts):
        frame = None
        try:
            frame = screenshot(client, source_name)
        except Exception as exc:
            last_error = str(exc)
            if "no source" in last_error.lower() or "not found" in last_error.lower():
                return None, last_error
        if not frame_is_blank(frame):
            return frame, ""
        if attempt + 1 < attempts:
            time.sleep(pause)
    return None, last_error


def grab_camera_frame(client, source_name: str, attempts: int = 2) -> tuple[np.ndarray | None, str]:
    """Snapshot the named OBS input. A flat green NDI frame is not a picture."""
    frame, error = read_source_frame(client, source_name, attempts=attempts, pause=0.3)
    if frame is not None:
        return frame, ""
    if error:
        return None, error
    return None, (
        "OBS returned a blank frame from " + source_name + ". "
        "Press New snapshot once that input is showing the table."
    )


class ObsSource:
    def __init__(self, host: str, port: int, password: str, source: str) -> None:
        import obsws_python as obs

        self.source = source
        self._client = obs.ReqClient(host=host, port=int(port), password=password or "", timeout=3)

    def read(self) -> np.ndarray | None:
        frame, _note = grab_camera_frame(self._client, self.source)
        return frame

    def close(self) -> None:
        self._client = None
