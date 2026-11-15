"""Shared sizes and game facts. Radius is measured per table, not taken from here."""

HOST = "127.0.0.1"
PORT = 8770
WARP_W = 800
WARP_H = 400
RADIUS_TOLERANCE = 0.20
STILL_FRAMES = 4
CUE_SPEED_FACTOR = 0.45
POCKET_REACH_FACTOR = 2.5
OCCLUSION_TIMEOUT_FRAMES = 40

# Visible balls on a fresh rack, including the cue ball.
RACK_COUNTS = {"game1": 16, "game2": 10, "game3": 11}
GAME_BALL = {"game1": 8, "game2": 9, "game3": 10}
RACK_SHAPE = {"game1": "triangle", "game2": "diamond", "game3": "either"}
