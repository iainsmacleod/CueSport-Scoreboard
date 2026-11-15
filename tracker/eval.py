"""Repeatable identity check on drawn World Balls.

    python -m tracker.eval
"""

from __future__ import annotations

import cv2
import numpy as np

from tracker.vision.identity import classify_ball


def _crop(hue: int, sat: int, val: int, stripe: bool = False, fill: tuple[int, int, int] | None = None) -> np.ndarray:
    image = np.zeros((80, 80, 3), dtype=np.uint8)
    if fill is None:
        color = cv2.cvtColor(np.uint8([[[hue, sat, val]]]), cv2.COLOR_HSV2BGR)[0, 0].tolist()
    else:
        color = list(fill)
    cv2.circle(image, (40, 40), 30, color, -1)
    if stripe:
        cv2.ellipse(image, (40, 40), (22, 12), 0, 0, 360, (245, 245, 245), -1)
    return image


def identity_report() -> dict:
    samples = []
    solids = {1: (28, 200, 220), 2: (110, 200, 200), 3: (4, 200, 200), 4: (140, 180, 180), 5: (12, 220, 220), 6: (70, 200, 180), 7: (4, 180, 80)}
    for number, hsv in solids.items():
        samples.append((number, _crop(*hsv)))
        samples.append((number + 8, _crop(*hsv, stripe=True)))
    samples.append((0, _crop(0, 0, 0, fill=(245, 245, 245))))
    samples.append((8, _crop(0, 0, 0, fill=(15, 15, 15))))
    correct = 0
    for expected, crop in samples:
        named = classify_ball(crop)
        if expected == 0 and named.get("kind") == "cue":
            correct += 1
        elif named.get("ball") == expected:
            correct += 1
    total = len(samples)
    return {"correct": correct, "total": total, "accuracy": correct / total}


def main() -> None:
    report = identity_report()
    print(f"identity accuracy {report['correct']}/{report['total']} ({report['accuracy']:.0%})", flush=True)


if __name__ == "__main__":
    main()
