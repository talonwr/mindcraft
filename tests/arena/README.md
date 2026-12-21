# Combat arena

Puts RED (this checkout's fighting code, mock model, the live modes in `red_modes.json`) in a walled 41x41 arena on a
local Paper 1.21.11 server, gives him a gear tier, summons a scenario's mobs, and scores the fight from the
server (RCON scoreboards: deaths, damage taken/blocked/dealt, kills). Runs on Chris's MacBook Pro under
`~/builds/mc-arena` (server/, videos/, tools/ for playwright-core, browsers/ for its Chromium). Never on the Mini.

## Start / stop the server (heap max 3G)

    tests/arena/server.sh start      # waits for "Done"
    tests/arena/server.sh status
    tests/arena/server.sh cleanup    # stops the server, RED's processes and any recording Chromium

## One scenario

    node tests/arena/run.js --scenarios skeleton_ring --tiers diamond --repeats 1 --name try1
    node tests/arena/run.js --scenarios skeleton_ring --tiers iron,diamond --repeats 3 --name ring_x

Add `--record first --video-label r2` to save a labelled MP4 (`~/builds/mc-arena/videos/red_<scenario>_<tier>_r2.mp4`).

## The suite

    node tests/arena/run.js --suite core --repeats 3 --name baseline --record first --video-label baseline

Suites (scenarios.js): `core` (horde5/10/20, skeleton_ring, creeper_skeleton, golem_horde x all tiers),
`hordes`, `extra`. Tiers: none, wood, stone, iron, diamond, netherite.

## Output

`results/<name>/` (git-ignored): `runs.jsonl` (one line per fight; a rerun with the same name resumes),
`results.json`, `summary.md`, `agent.log`. Positions are seeded by scenario and repeat, so every tier and every
version of the code meets the same spawns. Progress of the hill climb is in `PROGRESS.md`.
