import numpy as np

from tracker.shots.lifecycle import ShotLifecycle
from tracker.vision.tracks import IdentityTracker


def _ball(number, x, y, vx=0.0):
    return {"kind": "ball", "ball": number, "x": x, "y": y, "r": 16, "vx": vx, "vy": 0.0, "seen": True}


def _cue(x, y, vx=0.0):
    return {"kind": "cue", "ball": None, "x": x, "y": y, "r": 16, "vx": vx, "vy": 0.0, "seen": True}


POCKETS = np.array([[40, 40], [760, 40], [760, 360], [40, 360], [400, 30], [400, 370]], dtype=np.float32)


def _settle(life, tracks, frames=4, occluded=False):
    events = []
    for _ in range(frames):
        events = life.step(tracks, POCKETS, occluded, 16)
        if events:
            return events
    return events


def test_a_pot_is_proposed_only_after_the_cue_stops():
    life = ShotLifecycle(still_frames=3)
    still = [_ball(1, 200, 200), _cue(400, 200)]
    _settle(life, still)
    assert life.good is not None
    moving = [_ball(1, 200, 200, vx=2), _cue(400, 200, vx=20)]
    assert life.step(moving, POCKETS, False, 16) == []
    assert life.phase == "SHOT"
    gone = [_cue(500, 220), _ball(1, 50, 40)]
    life.step(gone, POCKETS, False, 16)
    gone = [_cue(500, 220)]
    events = _settle(life, gone)
    assert [event["kind"] for event in events] == ["pot"]
    assert events[0]["ball"] == 1


def test_occlusion_emits_nothing_while_the_shot_is_open():
    life = ShotLifecycle(still_frames=3)
    _settle(life, [_ball(3, 120, 80), _cue(300, 200)])
    life.step([_ball(3, 120, 80), _cue(300, 200, vx=20)], POCKETS, False, 16)
    blocked = life.step([], POCKETS, True, 16)
    assert blocked == []
    assert life.phase == "SHOT"


def test_a_long_block_is_uncertain():
    life = ShotLifecycle(still_frames=3)
    _settle(life, [_ball(3, 120, 80), _cue(300, 200)])
    life.step([_cue(300, 200, vx=20)], POCKETS, False, 16)
    events = []
    for _ in range(40):
        events = life.step([], POCKETS, True, 16)
    assert events and events[0]["kind"] == "uncertain"


def test_cue_leaving_after_a_shot_is_a_scratch():
    life = ShotLifecycle(still_frames=3)
    _settle(life, [_ball(2, 200, 200), _cue(400, 200)])
    life.step([_ball(2, 200, 200), _cue(420, 200, vx=18)], POCKETS, False, 16)
    events = _settle(life, [_ball(2, 210, 200)])
    assert any(event["kind"] == "scratch" for event in events)


def test_a_returned_ball_is_a_respot():
    life = ShotLifecycle(still_frames=3)
    _settle(life, [_cue(400, 200)])
    life.potted.add(4)
    life.step([_cue(400, 200, vx=18)], POCKETS, False, 16)
    events = _settle(life, [_ball(4, 220, 180), _cue(420, 200)])
    assert any(event["kind"] == "respot" and event["ball"] == 4 for event in events)


def test_a_nudge_does_not_start_a_shot():
    life = ShotLifecycle(still_frames=3)
    _settle(life, [_ball(1, 200, 200), _cue(400, 200)])
    nudged = [_ball(1, 200, 200), _cue(400, 200, vx=2)]
    life.step(nudged, POCKETS, False, 16)
    assert life.phase == "IDLE"


def test_identity_sticks_to_one_ball():
    tracker = IdentityTracker(vote_need=2)
    blob = {"x": 10, "y": 10, "r": 16, "name": {"kind": "ball", "ball": 6, "confidence": 0.9}}
    tracker.update([blob])
    tracks = tracker.update([{**blob, "x": 14}])
    assert tracks[0]["ball"] == 6
    second = {"x": 80, "y": 80, "r": 16, "name": {"kind": "ball", "ball": 6, "confidence": 0.9}}
    tracks = tracker.update([{**blob, "x": 18}, second])
    numbers = [track.get("ball") for track in tracks]
    assert numbers.count(6) == 1


def test_undo_restores_the_earlier_view():
    life = ShotLifecycle(still_frames=3)
    _settle(life, [_ball(1, 200, 200), _cue(400, 200)])
    life.step([_ball(1, 50, 40), _cue(400, 200, vx=20)], POCKETS, False, 16)
    life.step([_ball(1, 48, 42), _cue(430, 200, vx=12)], POCKETS, False, 16)
    _settle(life, [_cue(480, 200)])
    assert 1 in life.potted
    life.note_undo()
    assert 1 not in life.potted
    assert life.good and 1 in life.good["balls"]
