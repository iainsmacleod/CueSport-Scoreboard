"""Keep one identity per ball and carry it while the balls move."""

from __future__ import annotations

import numpy as np


class IdentityTracker:
    def __init__(self, vote_need: int = 3) -> None:
        self.vote_need = vote_need
        self.tracks: list[dict] = []
        self._next = 1

    def reset(self) -> None:
        self.tracks = []
        self._next = 1

    def update(self, blobs: list[dict]) -> list[dict]:
        unused = set(range(len(blobs)))
        for track in self.tracks:
            track["seen"] = False
            best = None
            best_dist = 1e9
            for index in unused:
                blob = blobs[index]
                dist = float(np.hypot(blob["x"] - track["x"], blob["y"] - track["y"]))
                limit = max(track["r"], blob["r"]) * 3.0
                if dist < limit and dist < best_dist:
                    best = index
                    best_dist = dist
            if best is None:
                track["missing"] = track.get("missing", 0) + 1
                continue
            blob = blobs[best]
            unused.discard(best)
            track["vx"] = blob["x"] - track["x"]
            track["vy"] = blob["y"] - track["y"]
            track["x"] = blob["x"]
            track["y"] = blob["y"]
            track["r"] = blob["r"]
            track["missing"] = 0
            track["seen"] = True
            self._vote(track, blob.get("name"))
        for index in unused:
            blob = blobs[index]
            track = {
                "id": self._next,
                "x": blob["x"],
                "y": blob["y"],
                "r": blob["r"],
                "vx": 0.0,
                "vy": 0.0,
                "missing": 0,
                "seen": True,
                "votes": {},
                "kind": None,
                "ball": None,
            }
            self._next += 1
            self._vote(track, blob.get("name"))
            self.tracks.append(track)
        self.tracks = [track for track in self.tracks if track.get("missing", 0) < 8]
        return [track for track in self.tracks if track.get("seen")]

    def _vote(self, track: dict, name: dict | None) -> None:
        if not name or name.get("kind") in (None, "unknown"):
            return
        if name.get("confidence", 0) < 0.45:
            return
        key = "cue" if name.get("kind") == "cue" else str(name.get("ball"))
        votes = track["votes"]
        votes[key] = votes.get(key, 0) + 1
        best = max(votes, key=votes.get)
        if votes[best] < self.vote_need:
            return
        if any(other.get("ball") == int(best) for other in self.tracks if other is not track and best.isdigit() and other.get("ball")):
            return
        if best == "cue":
            if any(other.get("kind") == "cue" and other is not track for other in self.tracks):
                return
            track["kind"] = "cue"
            track["ball"] = None
            return
        track["kind"] = "ball"
        track["ball"] = int(best)
