# Combat arena

Puts RED (this checkout's fighting code, mock model, the live modes in `red_modes.json`) in a walled 41x41 arena on a
local Paper 1.21.11 server, gives him a gear tier, summons a scenario's mobs, and scores the fight from the
server (RCON scoreboards: deaths, damage taken/blocked/dealt, kills). Runs on the workers in
`workers.json` (the primary is the VM fighen-vm since 2026-12-29; until then Chris's MacBook Pro mbp-boss, `~/builds/mc-arena`,
retired: paths with that name in older notes are history). `ARENA_HOME` holds server/. Never on the Mini.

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

## The auto-research loop (combat hill climb), phase 1: batches, the trial suite, the reference

A **batch** is one setup of RED. It may change only (1) target choice, (2) reflex numbers, (3) tactic switches with
their thresholds, all in `batches/<batch>.json` (checked against `batch.schema.json`: types, enums, min/max), and
(4) the fighting code itself (`src/agent/fight/`). A **trial** is one world: `enemies|gear|terrain|blocks|companion`.
Every batch runs the same suite (`suite.json`, `suite_version`).

    # a batch: the 50 hardest trials (by the reference batch), once
    node tests/arena/bulk.js --batch mybatch --stage screen --workers 6 [--note "one plain-English line"]
    # the whole suite x repeats (suite.json: 3)
    node tests/arena/bulk.js --batch mybatch --stage full --workers 6
    # the held-out exam seeds (results/<batch>/exam.jsonl): never used to keep or revert
    node tests/arena/bulk.js --batch mybatch --stage full --exam --workers 6
    # score (north-star.json), and a paired comparison with a confidence interval and the trials that got worse
    node tests/arena/score.js --batch mybatch --vs reference

Options: `--only id1,id2` (some trial_ids), `--seed-set NAME` (seeds of another set, to pair two batches on the same
seeds; default: the batch name, so every batch meets fresh seeds), `--minutes N`, `--time-scale N` (see below),
`--rehash` (only on a run a human directed: accepts changed locked files and writes `harness.lock`). A rerun of the
same batch and stage resumes (trial_id + seed already in trials.jsonl are skipped).

### Settings (`src/agent/fight/settings.js`)
RED's fight code reads its settings from the file in `RED_BATCH_SETTINGS` (bulk.js sets it to `batches/<batch>.json`)
once at start; anything left out keeps the default. The defaults are the constants the code had on 2026-12-21: batch
**reference** (`batches/reference.json` spells them out). Settings: `target.method` (nearest | score) and
`target.weights` (exponents on the score picker's harm / blows-to-kill / distance terms, the sweep bonus and the
keep-current edge; 1 = as before); `reflexes.*` (retreat health 8, retreat while running 5, eat at <= 12 health with
hunger < 18, flee distance 20, crit-jump window 330..120 ms before the blow within 3.9 blocks, sprint-in outside 3.6,
rush archers from 20, chase harmless from 12, shield block reflex off / drop 250 ms before the blow / threat within
2.7); `tactics.*` (pillar_up on, threat >= 3 or >= 4.5 when armour >= 12, >= 3 blocks; wall_in on, >= 3 archers,
>= 12 blocks; corner_run on, >= 3 archers; istack off; use_bow on). Not there yet (no code behind them, so no knob):
kiting distance, strafing, break line of sight, charge archers (removed in r3), engage distance.
`src/agent/fight/{targeting,reflexes,tactics}.js` are the entry points to the code each part of the settings drives;
the code itself still sits in `library/skills.js`, `combat.js`, `modes.js` (moving it physically is phase 2).

### The suite (`suite.json`, version 2026-12-21.1)
enemies 12 x gear 6 x terrain 5 (open, forest, water edge, hills, corridor; "building" dropped) x blocks 2 (64
cobblestone / none; replaces the *_nb tiers) x companion 5 = 3600, pruned to **3036 trials** (rules in the file, each
with its reason): wither / ghast / blazes only iron+ and never in the roofed corridor; ghast without the novice
companion. Fixed **5 minute** limit per trial. Food always; shield iron+; bow + arrows for blazes, ghast, wither.
`suite.js` expands it (`trials()`), makes seeds (`sha256(seed_set|trial_id|repeat)`), picks the screen
(`screenTrials`: the 50 lowest reference scores; before the reference has scores, a fixed stratified pick over every
enemy kind), validates batch files and computes the hashes.

### The companion (`companion.js`, a scripted mineflayer bot, not RED's code)
`TalonSim<k>` in arena k, placed 4 blocks from RED's start, the same gear as RED (no blocks / bow) unless hiding.
- `hiding`: in a 1-wide hole 2 deep, no gear, never fights (Talon in a hole while RED fights).
- `novice`: wanders, turns to what is in reach and swings every 1.2 s, half of them at the air; under 10 health it
  panics and sprints away from the nearest mob.
- `average`: walks at the nearest hostile within 16 (pathfinder), hits with the sword at its pace, eats under 14,
  backs off under 8.
- `skilled`: as average, plus the most-hurt mob in reach first, crit jumps, shield up between swings, strafes, eats
  under 16, backs off under 6.
Mobs target it as any player (nearest, follow range 48); provoked endermen alternate between RED and it. Recorded per
fight: companion_survived / health_left / damage_taken / hits_taken_by (`red` when RED hit it) / red_hits_on_companion /
companion_death_cause. A hit by RED on the companion zeroes the trial's score.

### Locked files and hashes
`harness_hash` = sha256 over `suite.js` LOCKED (run.js, bulk.js, agent.js, config.js, observer.js, rcon.js,
scenarios.js, environments.js, companion.js, suite.js, suite.json, score.js, batch.schema.json, server.sh,
timescale.mjs, red_modes.json). bulk.js refuses a batch when it differs from `harness.lock` unless `--rehash`.
north-star.json is not locked: re-tuning the score never needs a re-run. `code_hash` = sha256 over src/agent/fight/**,
library/skills.js, combat.js, modes.js, reflexes.js and the resolved settings.

### Time scale (phase 2b)
`--time-scale N`: the server runs `/tick rate 20N` (bulk.js paces it on MSPT), and RED's, the companion's and the
runner's clocks follow the server's ticks (`timescale.mjs`, preloaded through NODE_OPTIONS); socket.io / ws /
minecraft-protocol timers stay real. The fight's cap (suite: 5 minutes) is **game** time; every harness wait (RED's
join, 150 s; a command reply, 15 s; reset, kit and poll waits) is **real** time (`__redClock.realNow/realSleep`).
Validated speed and its numbers: PROGRESS.md ("Climb phase 2b"). Use the worker's **node@22**
(`node` in workers.json: `/usr/local/bin/node` on fighen-vm): node_modules' gl/canvas are built for it, and under node 24
RED's agent dies loading prismarine-viewer ("RED<k> did not join"). Validation batches: `--kind test` (meta.kind,
the dashboard leaves them out).

### Distributed runs (`coord.js`, on the Mini only)
(2026-12-29: history. coord.js kept its results on mbp-boss; it refuses to run now. The loop runs the fights.)

    node tests/arena/coord.js --batch reference --stage full --dry          # push the commit, check harness_hash on each worker
    node tests/arena/coord.js --batch reference --stage full --chunk 48 --time-scale N
    node tests/arena/coord.js --status --batch reference
    node tests/arena/coord.js --stop                                        # every worker: bulk, runners, bots, server
Workers in `workers.json` (gate always | idle; `node` per worker). It stops every worker (servers and bots) when the
batch is done, on SIGTERM / an error, after 45 min with no new fight or no usable worker, or after 72 h; it never
retries a chunk more than twice. The overnight reference run is the launchd agent `com.red.arena-coord` on the Mini
(`~/red/minecraft/combat-climb/arena-coord.sh`, runs once; log `~/Library/Logs/red-arena-coord.log`); stop it with
`launchctl bootout gui/$(id -u)/com.red.arena-coord`.

### Output (the dashboard's contract)
`results/<batch>/meta.json`: batch, note, created, stage (screen | full), git_commit, code_hash, settings (resolved),
suite_version, harness_hash, repeats, time_scale (+ plan_size, workers; kind "test" for validation batches).
`results/<batch>/trials.jsonl` (and `exam.jsonl`), one line a fight: batch, trial_id, scenario, tier, env, blocks,
companion, seed, repeat, at, duration, outcome (cleared | died | timeout | invalid), survived, mobs, kills (RED's own),
health_left, lowest_health, damage_taken, damage_blocked, damage_dealt, hits_landed, hits_taken_by, golem_hits,
death_cause ("slain by zombie", "shot by skeleton": the name taken out), turn_angle_mean, companion_survived (null
with none), companion_health_left, companion_damage_taken, companion_hits_taken_by, red_hits_on_companion,
companion_death_cause; plus time_scale, slot, summoned, mobs_left, swings, commit.
`results/<batch>/plan-<stage>.json` (the plan), `bulk-meta.json` (throughput), `runners/w<k>/` (logs).

### Score (`north-star.json`, `score.js`)
Per trial 0..1 = 0.5 kills/mobs + 0.2 RED survived + 0.2 companion survived + 0.1 health/20 (+ speed, weight 0);
with no companion its 0.2 is spread over the rest in proportion; golem hit or companion hit by RED = 0; invalid
fights left out. Batch score = mean over its trials (mean over repeats first) weighted by difficulty
max(0.2, 1 - reference's mean on that trial) (1 where the reference has none).

### The overnight loop (`loop.js`, on the Mini; launchd `com.red.arena-loop`)
    node tests/arena/loop.js                      # run / resume (state: results/loop/state.json, ledger: results/loop/ledger.jsonl)
    node tests/arena/loop.js --status             # incumbent, every candidate, its screen / full numbers
    touch tests/arena/results/loop/stop           # halts it at the next poll (30 s); every worker's arenas cleaned
    launchctl bootout gui/$(id -u)/com.red.arena-loop    # the same (SIGTERM)
    node tests/arena/loop.js --test --only-workers mini,mbp14 --ignore-window --screen-margin -1   # tiny check, kind test
No AI: candidates are the incumbent's settings with one knob stepped (coordinate search, both directions in turn)
or 1-3 knobs moved at random (step ~ sigma x the knob's range from batch.schema.json; sigma grows on a passed screen,
shrinks on a failed one; booleans flipped, enums switched; knobs that do nothing in these settings are not moved:
weights only with method score, a tactic's numbers only with it on, the shield numbers only with the block reflex on).
Each is `batches/loop-NNNN.json` (git-ignored) with `_meta.parent`. Screen: the 50 hardest trials by the reference,
1 repeat, on ONE seed set for everyone (`climb-screen-1`; `loop-0000` = the reference's settings on those seeds is
the first incumbent's screen). Pass = difficulty-weighted paired mean difference vs the incumbent's screen > 0.01;
passers go to the medium (2026-12-22): ~300 trials (`S.medium_ids`, picked once: not in the screen, reference mean 0.1-0.9,
round-robin over the scenarios, hardest first), 1 repeat on seed set `climb-medium-1`, any worker, machine-matched vs
the incumbent's medium (its screen batch, or its `medium_batch` after a re-run of its baselines: LAB.md, `retest_best` with stages; extras fill every worker); at most `--max-mediums` 4 queued/running; pass =
paired mean > 0, weighted > 0 and 95% CI lower bound > `--medium-ci-floor` -0.04 -> `waiting-full`, else
`medium-rejected`. At most 2 fulls queued/running (the best medium first), 3 passers waiting. Full: the whole suite x 3 on seed set
`reference` (paired seed for seed with the reference and every other full); new incumbent when the paired 95% CI
(score.js's t interval, over full-stage lines only: screen lines in the same batch folder are left out) is above 0
and the weighted difference is positive. The exam (suite.json `exam`): each new incumbent and the one before it (once at
start for the incumbent then) run the whole suite x 1 on the exam seeds as exam jobs (`loop-exam-<batch>-<k>`, bulk.js
`--exam`, fulls worker only, every other chunk there while exams wait (`--exam-order interleave`, default; `first`:
right after its extras; `after-fulls`: after its full chunks, which starves them while any group has a full queued)) into `results/<job>/exam.jsonl`; both done -> `exam-done` event. Never read by any keep / revert decision.
(2026-12-30, Talon: fighen-vm and fighen-mac are retired; the primary is **studio**, the Mac Studio over SSH to itself: `~/red/arena-worker.noindex`,
40 arenas at real time (1x; LAB.md), server 46590 / RCON 46600, everything at nice 10 through its `bin/node` and `bin/java`; smokes and replays in
`~/red/arena-smoke.noindex`, server 46690 / RCON 46700, slots 60-61. 10x is unfaithful there: -0.18. What follows about fighen-vm and
fighen-mac is history.)
Workers (`workers.json`; the primary was fighen-vm: always, 19 arenas, the only one for fulls and exams, prefers full chunks; mbp-boss, the
primary until 2026-12-29, is retired): mini (disabled; local, `~/red/arena-worker`,
22:30-06:30 only, 2 arenas, server 46590 / RCON 46600, slots 41-42; start only with memory free >= 40%), mbp14
(`~/red-arena`, portable Node 22 + Temurin 21, no Homebrew; 22:30-06:30, on AC, no input for 10 min, 3 arenas).
fighen-vm (an LXD VM on the shared Linux box fighen, SSH alias `arena-fighen` via ProxyJump fighen, 10.213.47.10 on lxdbr0, no
internet; 12 vCPU / 18 GiB, up all day; 19 arenas at **time scale 5** (at 10x its bots fall behind and score 0.22 low). The host
never deletes it: `red-arena-up` (21:00 Phoenix, and 3 min after boot) leaves a running VM alone, starts a stopped one with its
disk, and launches one from image `red-arena-base` only when there is none; `red-arena-down` (timer disabled) only stops it.
`red-arena-cpucap` holds it to 60% of fighen and lower when others work, so the whole machine stays under 80%. `host_gate`: no new
chunk, and with `while_running` two bad reads in a row hand a running one back with its overloaded fights voided, while
fighen's load1 > 14, MemAvailable < 4 GB, or the cap (`vm_cgroup`) leaves the VM under `min_vm_cpus`; `ephemeral`: the loop checks the
checkout's commit before each chunk and pushes it again to a rebuilt VM, and refuses the VM if package.json / patches changed
since the image. Host files: fighen:~/red-arena/vm/README.)
fighen-mac (Talon's work MacBook, M3 8 cores / 8 GB, SSH alias `fighen-mac`, one way from the Mini only): `~/red-arena`, portable
Node 22 + Temurin 21 by absolute path (no Homebrew; FIGHEN's own node and processes are not touched); like mbp14: 21:00-06:00,
AC, no input for 10 min, caffeinate; 5 arenas at time scale 10, heap 2G; guard at 25% memory free / swap +1 GB.
`workers.json` is read again while the loop runs (when its mtime changes): a worker's new settings (arenas, time_scale,
gates, env) apply between its chunks (a running chunk finishes as started, then its arenas are cleaned); an enabled /
added worker gets the code before its first chunk; a disabled / removed one is cleaned and dropped after its chunk; which
worker is primary / fulls is read only at the loop's start; a file that does not parse is ignored (logged). No restart of the loop needed.
`worker-guard.sh` runs beside each worker's server and stops its arenas itself (`worker-clean.sh`: only that
worker's arena processes, by path / pid file / cwd) on: memory free < 30% or swap +512 MB over the night's start
(mini: then off for the rest of the night), any input or battery (mbp14), the end of the window, or no chunk for
15 min. Each worker keeps its own lines; the loop merges them all into the Mini's `results/<batch>/` (trials.jsonl + meta.json with
`loop`), the lab's whole history (checked line for line against mbp-boss's last copy, 2026-12-29) and what the dashboard
(`~/red/arena-dash`, port 5690) reads. A line with no `worker` is an old mbp-boss fight.
When the fulls worker changes (`S.full_workers`), the loop's next start moves the fulls once (`moveFulls()`, event `fulls-moved`):
candidates' fulls under way start over there and exam jobs pinned to the old one stop; queue a `retest_best` slate for every
group before that start. A worker not reached 3 polls in a row gives its chunk back, and is cleaned at the next contact.
Stops itself after 72 h from its first start, 45 min with no new fight, 5 tick errors or 9 failed chunk starts in a
row, or 3 stages in a row with under half their fights.

### Situation groups (`groups.json`, 2026-12-22)
Talon: each group is a completely separate hill-climb with its own best setup; combining the winners into RED's fight
code is done by hand later, not by the lab. `groups.json` (locked: harness_hash 3c6eb2af57e8a841 from 2026-12-22)
filters suite.json's dimensions (a dimension left out = every value); `suite.js` `groupOf(trial_id)` / `groupTrials` /
`checkGroups` (every trial in exactly one group). Groups: melee-light-blocks 450 trials (horde5/10/20, golem_horde,
drowned_land, endermen; gear none/wood/stone; blocks), melee-light-noblocks 450 (the same, no blocks), melee-heavy 900
(the same enemies, iron/diamond/netherite), archers 900 (skeleton_ring, creeper_skeleton, pillagers), archers-bow 900 (the same three with a bow and 64 arrows in
RED's kit: skeleton_ring_bow, creeper_skeleton_bow, pillagers_bow; Talon 2026-12-22, harness b0f9ce95438ac985; the
reference's fights on them were added by re-running coord.js on the reference, which skips what it has), the bow toggle on
every ground fight (Talon 2026-12-22 8:55 PM, harness 1213329365e44c77): melee-light-blocks-bow 450, melee-light-noblocks-bow 450 and
melee-heavy-bow 900 (horde5_bow, horde10_bow, horde20_bow, golem_horde_bow, drowned_land_bow, endermen_bow; the melee groups
again with a bow and 64 arrows), flyers 336 (blazes,
ghast, wither). In `loop.js` each group (`S.groups[g]`) has its own incumbent, screen (its 50 hardest trials by the
reference spread over its enemy kinds, `spreadScreenTrials`: an even share per kind, leftover to the kinds with the
most trials, the hardest inside each; Talon 2026-12-22; 2026-12-28: in the `--screen-floor-groups` (default archers,
archers-bow; `all` / `none`) only trials the reference scores >= `--screen-floor` 0.1 are eligible, and a group whose rule
changes gets its screen and medium picked again at the loop's start, `respread()`), medium (`pickMedium` over the group, not in its screen, up to 300), full (its
trials x 3, fulls workers), exam (its trials on the exam seeds; pairs carry `group`), candidates, filler search (sigma,
coordinate cursor, seen list) and the same statistics and rules over its own trials; `--max-waiting / --max-fulls /
--max-mediums` apply per group. Every batch has `group`; state, ledger and events carry it. Fights are shared where the
pairing allows: seeds depend only on seed set + trial + repeat, so `B.reuse` (batches with the same settings, defaults
filled in; not for a `retest`) counts their lines (and their extras') as B's and a stage's chunks hold only the missing
trials. The first incumbent (`loop-0000` screen, `reference` full) serves every group; its extras carry `xgroup`.
Until `--fulls-first-until` (default 2027-01-01 06:48Z, the loop's 240 h stop; 2026-12-29) the fulls worker takes only full
chunks while any group has one queued, and a medium passer whose CI reaches 0 is held in `waiting-full` (a slate's `fulls`
still sends it). A group's fulls run the one under way first, then the best medium.
Scheduling: extras first, then a group by weighted round-robin (stride: fights handed out per group / weight, weight =
1 - the group's incumbent's mean full score, `--group-weights even` for 1 each; a group with nothing queued banks no
credit), then that group's work in the worker's stage order; exams on the fulls worker once no full chunk waits.
A state from before the groups is migrated once at start: every group starts from the overall incumbent; screens and
mediums in flight are cancelled (their open slates end with a `slate-done` marked `superseded`); setups waiting for or in
a full run become one full-stage setup per group (`how: regrouped`, reusing the old batch's full fights).
`--groups a,b` climbs only those (tests); `--workers-file F` another workers file (tests); `--plan --state-dir D` on a copy
of the state: migrate, fill each group's queue, print it and the fulls worker's next chunks, touch no worker.

    node tests/arena/loop.js --test --prefix groups --groups melee-light-blocks,flyers --workers-file W --no-ref-sync --ignore-window --screen-margin -1
    node tests/arena/lab.js bests [--group G]     # each group's best settings, its full-run score (own and vs the reference)

### The lab (`lab.js`, option pieces; LAB.md)
`node tests/arena/lab.js <command>` prints one JSON object (`{"error": ...}` and exit 1 on an error): status, results,
options, history, start-test (slates to `results/loop/slates/pending/`; `group` required), smoke, submit, merge, reject,
decline, health, pause, resume, wake-plan, mark-woken, events, fights, replay, bests. `--group G` on status, history,
options, results, fights, replay, health, smoke, bests: one group. Its own state: `results/loop/lab.json`.
**Option pieces**: `options/<piece>.json` (`piece`, `by` tactician | designer, `why`, `options: [{path, schema, default,
description}]`; schema boolean, integer / number with minimum + maximum, or enum; defaults off: false, "off", or "v1" for a
`<tactic>.version`). `suite.js` validates them (`loadOptions`), adds their paths to `validateBatch`, and `allOptions()` lists
core + piece knobs in loop.js's KNOBS shape (`withOptionDefaults(settings)` fills a piece's defaults in). The bot gets every
option's default in `src/agent/fight/settings.js`, so a batch that leaves a piece out fights exactly as before. Code:
`src/agent/fight/pieces/<piece>/index.js`, loaded by `pieces/index.js` only when one of its options is not at its default;
hooks `install(bot)` (reflexes.js), `plan(agent, ctx)` (combat.js, each round, may take it), `targetScore(bot, e, score)`
(skills.targetScore), `versions` + `pick(path, v1)` (the Designer's switch). Option files are not locked.
**Smoke checkout** (on the primary: `smoke` in its workers.json entry, `smokebox.js`; fighen-vm since 2026-12-29):
`~/arena-smoke/mindcraft` (a copy of ~/red-arena/mindcraft with its node_modules, takes pushes, detached),
`~/arena-smoke/server` (the arena server's files without its world; server 25690, RCON 25700, query 25765, its own RCON
password), slots 20-21 (MindServer 8150-8151), time scale 5, heap 2G. The first
smoke on a fresh world fights during world generation (RED dies in seconds): run one throwaway smoke after a new world.

### Replays (`replay.js`, lab.js `fights` / `replay`): seeing why RED lost a fight
`run.js --timeline <file>` (off by default; a run without it writes exactly the lines it did) appends one fight's timeline
as JSON lines: a `fight` head (trial, seed, kit, mobs), a sample every 0.5 s of game time (`k:"s"`: RED's place from the
arena's centre, facing, health, food, held / off-hand item, `do`: attack:<mob#id>, block, eat, bow, sprint, jump / fall,
pillar, wall_in, corner, creeper_stand, retreat; and every mob / the companion within 24: [type, id, x, y, z, health,
distance]), events (`k:"e"`: hit_taken {by, via, dmg}, hit {on, dmg}, golem_hit, companion_hit, kill {who, by}, death,
death_msg, block (shield), shield_broken, tactic {say}, action {label}, flag {pillar|wall_in|corner on/off}, log, shot,
near (a projectile within 4)) and an `end` line (the result, and with --record the video's cut and its game-time map).
RED's side is `src/agent/timeline.js`, loaded only when RED_TIMELINE_LOG is set (read-only; outside src/agent/fight, so
codeHash is unchanged); times are the server's ticks from the fight's start. Under a time scale the recorder runs in a
child process on the real clock (`recorder-child.mjs`): playwright's video came out empty on the scaled clock.

    node tests/arena/lab.js fights --batch loop-0042 [--trial T] [--worst 20]      # its fights, the worst first
    node tests/arena/lab.js replay --batch loop-0042 --trial 'horde20|none|open|noblocks|none' [--repeat r] [--vs B2]
    node tests/arena/replay.js --settings my.json --trial T --seed 1a2b3c4d5e6f [--time-scale N] [--commit C]

A replay runs ONE fight again on the primary in its smoke checkout (slot 20, and 21 for the `--vs` side at the same time;
never the loop's slots; it takes the smoke lock `loop-bulk.pid`, so a smoke and a replay never overlap) with
`--timeline --record all`, at the result line's time scale but at most 5 (the video is real time), on this checkout's
HEAD (pushed there). Back on the Mini in `results/replays/<id>/`: `timeline.jsonl`, `summary.txt` (the result, totals,
the biggest damage spike, time spent per activity, then second by second at the key moments), `frame-N-<moment>-t<s>.png`
(start, first contact, the damage spike, before the death and the death, or the last kill; 4-8), `fight.mp4`,
`trial.json` (the replay's own line) and `replay.json` (everything, with paths); `vs/` the same for `--vs`. About 1
minute for a short fight, 2 for one that runs the full 5 minutes. A fight is not deterministic: the replay may end
otherwise than the original (`note` says so). The caption in the video lags up to ~1.5 s of game time; the frames are
placed by the recording's own clock. Needs `~/arena-smoke/{tools,browsers}` (playwright-core 1.66.1 with its Linux headless Chromium,
WebGL in software) and `/usr/bin/ffmpeg` on the VM, which has no internet: fighen:~/red-arena/dl/fetch.sh gets them,
`install-replay-tools.sh` puts them in.
