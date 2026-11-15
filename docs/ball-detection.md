# Ball detection

Local companion for the OBS dock. It watches the table camera, proposes what changed, and waits. The dock confirms, then uses the scoring paths it already has. Video stays on the streamer's machine.

The scoreboard is GPL-3. The tracker uses OpenCV and NumPy, which can be shipped inside that license. A YOLO model is not included. Ultralytics is AGPL-3.0 and would change the license of the copy streamers install.

## What the dock already does

The OBS dock in `control_panel.html` is the scorer.

- Pot or unpot a ball: `togglePot` in `common/js/control_panel.js`. For 8-ball, 9-ball, and 10-ball that includes a legal win, an early 8, and putting a faded ball back.
- Foul: `applyPoolFoul`.
- Undo: `undoLastScoringAction`.
- Group choice after the break: `resolveBallElection`.

Cloud, when it is connected, only relays those same actions. There is no ball-pocketed HTTP endpoint, and the tracker does not call the cloud.

## How to run

From the repo root, with Python 3.11 or newer:

```text
pip install -r tracker/requirements.txt
python -m tracker
```

The process listens on `ws://127.0.0.1:8770`. The dock cannot start it. One process per dock. A second copy fails because the port is taken.

In the dock, turn on Ball Scoring, set Ball Variant to World Balls, and choose the breaker. Table tracking stays off until its own switch is on. Snooker, straight pool, bank, and one pocket stay manual.

The tracker reuses the OBS WebSocket address and password from OBS Remote Control and Replay Settings. The password is sent to the local process and kept in memory. Frames are JPEG snapshots of the named camera input at that input's own size.

## Calibration

The streamer freezes one frame and clicks the cloth corners: far-left, far-right, near-right, near-left. That is the homography onto a 2:1 top-down view. The six pockets start at the corners and the two side midpoints and can be dragged. Cloth color is the middle of that view.

Ball radius is measured from a full fresh rack, not from a fixed ball-to-table ratio.

| Game | Balls that must be visible | Rack |
| --- | --- | --- |
| 8-ball | 16 | Triangle of 15, cue may sit apart |
| 9-ball | 10 | Diamond of 9, cue may sit apart |
| 10-ball | 11 | Triangle or diamond of 10, cue may sit apart |

Neighbors in the rack sit about one diameter apart. A bad rack returns the count it found, for example "found 14 of 16 balls", and the dock draws those circles. The profile is stored in the dock. If a later frame no longer matches the cloth, the tracker warns and does not change the profile.

## Proposals

The tracker sends one proposal at a time. Nothing is scored until the host answers.

| Kind | Meaning | Confirm does |
| --- | --- | --- |
| `pot` | A ball is gone and was last seen near a pocket | `togglePot` on that ball |
| `respot` | A faded ball is on the table again | `togglePot` to bring it back |
| `scratch` | The cue ball left during a shot and did not return | `applyPoolFoul` |
| `off_table` | A ball vanished away from every pocket | `applyPoolFoul` |
| `uncertain` | The count does not add up, or the view stayed blocked | Keep the score |

Dismiss leaves the score unchanged and makes the current view the tracker's baseline, so the same proposal is not repeated. Undo uses the dock's undo. The tracker then restores the baseline from before that confirm, and the next real shot is compared with that restored view.

A shot starts when the cue ball moves, not when someone picks it up or nudges it. The before-state is the last clear, still view, not the frame where a player is leaning over the table. A person over the cloth produces no pot. Balls on the table plus balls the tracker has already accepted must match the rack. A mismatch is `uncertain`.

Identity is color plus how much of the inner ball is white. Hue separates the solids. White plus that color is the stripe. The cue ball is the white ball. The 8 is the black ball. This names World Balls. Other ball variants are left on manual scoring.

## Message shape

Dock to tracker:

- `config`: armed, frames per second, OBS address, password, source name, game type, calibration profile.
- `calibrate`: take one snapshot.
- `profile`: corners and pockets, as fractions of the frame.
- `resolve`: proposal id, `accept` or `dismiss`.
- `undo`: the host undid the last accepted proposal.

Tracker to dock:

- `status`: `connected`, `holding`, `tracking`, `drift`, `helper` error text.
- `frame`: one JPEG snapshot for calibration.
- `calibration`: `ok`, `found`, `expected`, `radius`, `message`.
- `proposal`: `id`, `kind`, `ball`, `confidence`, `source` (`auto` until the host answers).

## Parked

- NDI, RTSP, and a virtual camera.
- Cloud tokens and any new scoring endpoint.
- Sending proposals without a host confirmation.
- YOLO and other detectors, unless their license can sit inside GPL-3.
