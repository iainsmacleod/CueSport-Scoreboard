"""Local WebSocket the dock connects to. One process, one dock, no video stored."""

from __future__ import annotations

import asyncio
import base64
import json
import threading
import time
from typing import Any
from urllib.parse import urlparse

import cv2
import numpy as np

from tracker.calibration.rack import measure_rack
from tracker.calibration.table import cloth_sample, warp_pockets, warp_table
from tracker.config import HOST, PORT
from tracker.pipeline import Pipeline


def _encode_jpeg(frame: np.ndarray) -> str:
    ok, buffer = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 80])
    if not ok:
        return ""
    return base64.b64encode(buffer.tobytes()).decode("ascii")


def _draw_peaks(frame: np.ndarray, corners: list[dict], peaks: list[dict]) -> np.ndarray:
    """Circles on the camera photo, so the corner marks stay where they were clicked."""
    if not peaks or len(corners) != 4:
        return frame
    _warped, matrix = warp_table(frame, corners)
    inverse = np.linalg.inv(matrix)
    out = frame.copy()
    points = np.float32([[peak["x"], peak["y"]] for peak in peaks]).reshape(-1, 1, 2)
    mapped = cv2.perspectiveTransform(points, inverse).reshape(-1, 2)
    for peak, (x, y) in zip(peaks, mapped):
        edge = cv2.perspectiveTransform(
            np.float32([[[peak["x"] + float(peak["r"]), peak["y"]]]]),
            inverse,
        ).reshape(-1, 2)[0]
        radius = max(4, int(round(float(np.hypot(edge[0] - x, edge[1] - y)))))
        cv2.circle(out, (int(round(float(x))), int(round(float(y)))), radius, (0, 0, 255), 2)
    return out


class Service:
    def __init__(self) -> None:
        self.clients: set = set()
        self.loop: asyncio.AbstractEventLoop | None = None
        self.outbox: asyncio.Queue | None = None
        self._lock = threading.Lock()
        self._config: dict[str, Any] = {}
        self._obs = None
        self._obs_key = None
        self._grab_note = ""
        self.pipeline = Pipeline()
        self._queue: list[dict] = []
        self._waiting: dict | None = None

    def update_config(self, message: dict) -> None:
        with self._lock:
            self._config = dict(message)
        if not message.get("armed"):
            self.pipeline.reset()
            self._queue.clear()
            self._waiting = None

    def snapshot_config(self) -> dict:
        with self._lock:
            return dict(self._config)

    def emit(self, payload: dict) -> None:
        if self.loop is None or self.outbox is None:
            return
        asyncio.run_coroutine_threadsafe(self.outbox.put(payload), self.loop)

    async def broadcast(self, payload: dict) -> None:
        text = json.dumps(payload)
        stale = []
        for client in list(self.clients):
            try:
                await client.send(text)
            except Exception:
                stale.append(client)
        for client in stale:
            self.clients.discard(client)

    def _offer(self, proposals: list[dict]) -> None:
        if not proposals:
            return
        if self._waiting:
            changed = proposals[0].get("id") != self._waiting.get("id")
            if changed:
                self._queue.clear()
                self._waiting = {
                    "type": "proposal",
                    "id": proposals[0].get("id"),
                    "kind": "uncertain",
                    "confidence": 0.4,
                    "source": "auto",
                    "detail": "The table changed before the last proposal was answered.",
                }
                self.emit(self._waiting)
            return
        if any(item.get("kind") == "uncertain" for item in proposals):
            self._queue = [item for item in proposals if item.get("kind") == "uncertain"][:1]
        else:
            self._queue.extend(proposals)
        self._pump()

    def _pump(self) -> None:
        if self._waiting or not self._queue:
            return
        self._waiting = self._queue.pop(0)
        self.emit(self._waiting)

    def resolve(self, message: dict) -> None:
        action = message.get("action")
        if action == "dismiss":
            self.pipeline.shots.note_dismiss(self.pipeline.shots.good)
        self._waiting = None
        self._pump()

    def undo(self) -> None:
        self.pipeline.shots.note_undo()
        self._waiting = None
        self._queue.clear()

    def _connect_obs(self, obs_cfg: dict):
        import obsws_python as obs

        host = obs_cfg.get("host") or "127.0.0.1"
        port = int(obs_cfg.get("port") or 4455)
        password = obs_cfg.get("password") or ""
        key = (host, port, password)
        if self._obs is not None and self._obs_key == key:
            return self._obs
        self._obs = obs.ReqClient(host=host, port=port, password=password, timeout=3)
        self._obs_key = key
        return self._obs

    def grab(self, config: dict, fresh: bool = False) -> np.ndarray | None:
        from tracker.capture.obs_source import grab_camera_frame

        source = (config.get("source") or "").strip()
        if not source:
            self._grab_note = "Name the OBS camera input."
            return None
        client = self._connect_obs(config.get("obs") or {})
        frame, note = grab_camera_frame(client, source, attempts=6 if fresh else 2)
        if frame is None:
            self._grab_note = note or "OBS did not return a frame."
            return None
        self._grab_note = ""
        return frame

    def calibrate(self) -> None:
        config = self.snapshot_config()
        frame = self.grab(config, fresh=True)
        if frame is None:
            self.emit({"type": "status", "state": "obs-error", "detail": self._grab_note or "OBS did not return a frame."})
            return
        self.emit({
            "type": "frame",
            "width": int(frame.shape[1]),
            "height": int(frame.shape[0]),
            "jpeg": _encode_jpeg(frame),
            "note": self._grab_note,
        })
        self._last_frame = frame

    def apply_profile(self, message: dict) -> None:
        frame = getattr(self, "_last_frame", None)
        corners = message.get("corners") or []
        pockets = message.get("pockets") or []
        game = message.get("game") or "game1"
        if frame is None or len(corners) != 4:
            self.emit({"type": "calibration", "ok": False, "found": 0, "expected": 0, "message": "Freeze a frame first."})
            return
        warped, matrix = warp_table(frame, corners)
        cloth = cloth_sample(warped)
        pocket_xy = None
        if len(pockets) >= 6:
            pocket_xy = warp_pockets(pockets, matrix, frame.shape[1], frame.shape[0])
        result = measure_rack(warped, cloth, game, pockets=pocket_xy)
        overlay = _draw_peaks(frame, corners, result.get("peaks") or [])
        self.emit({
            "type": "calibration",
            "ok": bool(result["ok"]),
            "found": result["found"],
            "expected": result["expected"],
            "radius": result["radius"],
            "message": result["message"],
            "cloth": cloth,
            "jpeg": _encode_jpeg(overlay),
        })

    def worker(self) -> None:
        while True:
            config = self.snapshot_config()
            fps = min(15, max(1, int(config.get("fps") or 5)))
            delay = 1.0 / float(fps)
            if not config.get("armed"):
                time.sleep(0.2)
                continue
            profile = config.get("profile") or {}
            if not profile.get("radius"):
                time.sleep(0.2)
                continue
            started = time.monotonic()
            try:
                frame = self.grab(config)
                if frame is None:
                    self.emit({"type": "status", "state": "no-frame", "detail": "OBS returned an empty snapshot."})
                else:
                    result = self.pipeline.step(frame, profile)
                    if result.get("drift"):
                        self.emit({"type": "status", "state": "drift", "detail": "The table no longer lines up. Calibrate again."})
                    else:
                        if result.get("proposals"):
                            self._offer(result["proposals"])
                        seen = int(result.get("seen") or 0)
                        noun = "ball" if seen == 1 else "balls"
                        self.emit({
                            "type": "status",
                            "state": "tracking",
                            "detail": f"Seeing {seen} {noun}",
                            "seen": seen,
                        })
            except Exception as exc:
                self._obs = None
                self._obs_key = None
                self.emit({"type": "status", "state": "obs-error", "detail": str(exc)})
                time.sleep(1.0)
                continue
            elapsed = time.monotonic() - started
            time.sleep(max(0.0, delay - elapsed))


SERVICE = Service()


def _obs_from_address(address: str, password: str) -> dict:
    parsed = urlparse(address if "://" in address else "ws://" + address)
    return {"host": parsed.hostname or "127.0.0.1", "port": parsed.port or 4455, "password": password}


async def _handler(websocket) -> None:
    SERVICE.clients.add(websocket)
    await websocket.send(json.dumps({"type": "status", "state": "connected", "detail": "Helper connected"}))
    try:
        async for raw in websocket:
            try:
                message = json.loads(raw)
            except json.JSONDecodeError:
                continue
            kind = message.get("type")
            if kind == "config":
                obs = message.get("obs") or {}
                if message.get("obsAddress"):
                    obs = _obs_from_address(str(message.get("obsAddress")), str(message.get("obsPassword") or ""))
                message["obs"] = obs
                SERVICE.update_config(message)
                state = "tracking" if message.get("armed") else "holding"
                await websocket.send(json.dumps({"type": "status", "state": state, "detail": "Config applied"}))
            elif kind == "calibrate":
                try:
                    SERVICE.calibrate()
                except Exception as exc:
                    await websocket.send(json.dumps({
                        "type": "status",
                        "state": "obs-error",
                        "detail": str(exc),
                    }))
            elif kind == "profile":
                try:
                    SERVICE.apply_profile(message)
                except Exception as exc:
                    await websocket.send(json.dumps({
                        "type": "calibration",
                        "ok": False,
                        "found": 0,
                        "expected": 0,
                        "message": str(exc),
                    }))
            elif kind == "resolve":
                SERVICE.resolve(message)
            elif kind == "undo":
                SERVICE.undo()
    finally:
        SERVICE.clients.discard(websocket)


async def _pump() -> None:
    assert SERVICE.outbox is not None
    while True:
        payload = await SERVICE.outbox.get()
        await SERVICE.broadcast(payload)


async def serve() -> None:
    import websockets

    SERVICE.loop = asyncio.get_running_loop()
    SERVICE.outbox = asyncio.Queue()
    threading.Thread(target=SERVICE.worker, name="table-tracker", daemon=True).start()
    print(f"Table tracker listening on ws://{HOST}:{PORT}", flush=True)
    async with websockets.serve(_handler, HOST, PORT):
        await _pump()
