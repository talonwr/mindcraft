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

## Bulk runs (hundreds of fights an hour, no video)

`bulk.js` starts N runners at once on the one server. Runner k has its own walled arena 120 blocks east per slot
(`--slot k`: centre x = 120k), its own bot `RED<k>`, watcher `Cam<k>` and MindServer port 8130+k; they split one
plan (`--shard k/N`) and append every result to one JSONL. Real time throughout: the bot's code runs on
wall-clock timers, so the server tick rate is never changed. Between fights: mobs and drops killed, the arena and
its terrain rebuilt, RED's health, hunger, effects and kit reset over RCON (about 4 s).

    node tests/arena/bulk.js --workers 6 --scenarios horde10,skeleton_ring --tiers iron,diamond \
        --envs open,forest --repeats 20 --out tests/arena/results/bulk/x.jsonl --label base --minutes 20
    # A/B at once, same server load: two bulks on different slots, one label each
    node tests/arena/bulk.js --workers 3 --first-slot 1 ... --label nearest --picker nearest
    node tests/arena/bulk.js --workers 3 --first-slot 4 ... --label score --picker score
    # a candidate switched on by an environment variable for the bots
    node tests/arena/bulk.js ... --label rush --set RED_ARCHER_RUSH=1

Memory: each runner is about 450 MB (runner + watcher, the bot's two processes); 6 runners plus the 3G server
stay under 6 GB. `--max-time` (default 90 s) caps a fight. A runner that dies is started again and resumes its share.

Each JSONL line: scenario, env, tier, repeat, seed, commit (+dirty when src/ had changes), label, picker, slot,
summoned, survived, outcome (cleared | died | timeout | invalid), health_left, lowest_health, time_to_clear,
duration, kills, mobs, damage_taken / blocked / dealt, golem_hits, death_cause, hits taken by kind.
"invalid" (every mob gone in the first 5 s with no kill) is left out of the summaries.

    node tests/arena/summary.js --jsonl tests/arena/results/bulk/x.jsonl            # per cell: survival + Wilson 95% CI, health ± 95%
    node tests/arena/summary.js --jsonl x.jsonl --by label nearest score              # before/after by label
    node tests/arena/summary.js --jsonl x.jsonl,y.jsonl --by commit b067228 abc1234   # before/after by commit

## Environments (`--envs`, environments.js)

Built with /fill before every fight, seeded by environment and repeat: `open` (flat floor), `forest` (16 oaks:
cover, and trunks in the way), `water` (a 3-deep lake from 7 blocks east, sand edge; mobs on the land side),
`hills` (mounds 2-3 high, walls raised to 7), `corridor` (5 wide, 3 high, roofed; the scenario's ring folded into
it at the same distances), `building` (open, plus 64 cobblestone). A mob whose spot is a trunk, water or rock is
moved to the nearest free column, never closer than 6 blocks to RED.

## Settings for A/B

- `RED_TARGET_PICKER` (or settings.target_picker): `nearest` (the old choice) or `score` (skills.targetScore:
  mob harm per second / blows to kill from its health left, less for distance; i-frames respected; sweep bonus
  with a sword). `--picker` in run.js / bulk.js.
- `RED_ARCHER_RUSH=1`: archers rushed at a weave with a shield too (candidate).
