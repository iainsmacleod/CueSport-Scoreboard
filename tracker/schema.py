"""Proposal messages exchanged with the dock. The dock scores; these do not."""

from __future__ import annotations

import uuid
from typing import Any


def proposal(kind: str, ball: int | None = None, confidence: float = 0.0, detail: str = "") -> dict[str, Any]:
    body: dict[str, Any] = {
        "type": "proposal",
        "id": uuid.uuid4().hex,
        "kind": kind,
        "confidence": round(float(confidence), 3),
        "source": "auto",
        "detail": detail,
    }
    if ball is not None:
        body["ball"] = int(ball)
    return body


def sort_pots(items: list[dict], game_ball: int | None) -> list[dict]:
    """Object balls first so a following game ball sees them already scored."""

    def key(item: dict) -> tuple:
        number = int(item.get("ball") or 0)
        return (1 if game_ball and number == game_ball else 0, number)

    pots = [item for item in items if item.get("kind") == "pot"]
    rest = [item for item in items if item.get("kind") != "pot"]
    pots.sort(key=key)
    return pots + rest
