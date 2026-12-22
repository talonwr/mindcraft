# Combat hill climb: progress

Numbers are from `tests/arena/results/bulk/*.jsonl` (git-ignored) on Chris's MacBook Pro, real time, 41x41 arenas.
Survival = not dead at the end (a timeout counts as survived; kills are given beside it).

## Round 2 baseline (before this round; 50 of 108 fights, one runner, videos on)

horde5 won at every tier; horde10 wood/stone 1 of 2; horde20 broken spawn (cleared in 1.3 s with 0 kills);
no gear: timeouts; skeleton_ring: died at every tier incl. netherite; creeper_skeleton won wood/stone/iron.

## Round 3 (2026-12-21)

### Harness: throughput
- bulk.js: N runners at once, each its own arena (120 blocks apart), bot RED<k>, watcher, MindServer port; one JSONL;
  no video unless `--record`. Real time (no tick-rate change). Reset between fights ~4 s over RCON.
- Measured: 6 runners on mixed horde/ring fights: **~635 fights/hour**; 8 runners (6 + 2 ring): ~980/hour.
  Memory with 8 runners + 3G server: under 4.5 GB, memory_pressure free 61-67%.
- summary.js --jsonl: per scenario x env x tier survival with Wilson 95% CI, health mean ± 95%; `--by label|commit A B` diff.

### Tests fixed
- horde20: zombies spread 2.2+ blocks apart over 10-19 blocks (was a clump). Now a real fight: RED pillars and kills all 20
  (iron 14/14, diamond 16/16 cleared, 0-2 damage).
- A mob count reply that is not a count is no longer read as 0 ("cleared" with every mob alive); a clear in the first
  5 s with no kill is marked `invalid` and left out.
- Environments (environments.js): open, forest, water (lake edge), hills, corridor (roofed), building (+64 cobble).

### Candidates
| candidate | cells | before | after | verdict |
| --- | --- | --- | --- | --- |
| target picker `score` (harm/s per blow-to-kill, i-frames, sweep bonus) vs `nearest`, run side by side | horde10 iron | 12/13, 16.4 hp | 10/14, 13.7 hp | not better: kept as a setting (`RED_TARGET_PICKER=score`), default stays `nearest` (375b898) |
| same | horde20 iron / diamond | 12/12, 13/13 (20 hp) | 10/12, 11/13 | worse |
| same | horde10 diamond; ring iron / diamond | 20/20; 0/20, 0/11 | 20/20; 0/20, 1/12 | no difference |
| archers rushed at a weave with a shield too (`RED_ARCHER_RUSH=1`) | ring iron / diamond | 0/20, 1/12 | 0/13, 1/13 | dropped, code removed |
| ring wall-in, first try (soft blocks only when armed, so with cobble it never fired) | ring iron / diamond | 0/20, 1/12 | 1/5, 0/4 | fixed below |
| ring wall-in: archers on more sides than the shield covers -> wall in (cobble allowed), fight from a window (doorFight) | ring iron / diamond | 0/20, 1/12 (8%) | 6/6, 5/5 (+1 invalid); health 17.6, 14.0; 0-9 kills of 20, all to the 90 s cap | KEPT, default on (n 11 < 20 asked for: the fights now last the full 90 s; the jump from 1/32 to 11/11 is far outside chance) |
| fists: towerFight swings at the hand's pace (270 ms fist, was 650) | horde10 none | round 2: timeouts, 0-2 kills | punches from the pillar: 97 hits, 85 damage, 0 kills in 60 s (7/7 runs) | kept (c7a5e83), not enough alone |
| fists: scored choice + i-frames on the pillar (`score` picker, side by side with `nearest`) | horde10 none, open, 60 s | 7/7 survived, 0 kills, 85 dealt | 7/7 survived, 6-7 kills, 161 dealt | KEPT: the pillar fight uses the scored choice whenever the hands are empty (measured with score on the ground too) |

### Environments (best version: wall-in on, picker nearest), 60 s cap, n = 1-2 per cell (smoke level, not a measure)
skeleton_ring diamond survived in all six (open 2/2, forest, water, hills, corridor, building 1/1 each, 11.5-20 hp).
horde10 iron survived in all six (14.4-20 hp, 10/10 kills). horde10 no gear: survived open and forest (on the pillar,
0 kills), died in water, hills, corridor, building.

## Next
1. Fists: he punches (97 hits, 87 damage in 60 s on the pillar) but spreads them over all ten zombies and kills none;
   in hills / corridor / water / building he dies (no pillar there or it fails). Focus the most-hurt in reach from the
   pillar, and respect i-frames (a fist recovers in 270 ms, a mob is invulnerable for 500 ms).
2. The ring with the wall-in survives but kills 0-9 of 20 in 90 s: fight out of the window faster, shield toward the window.
3. Environments at n >= 20 per cell, and the rest of the core suite (creeper_skeleton, golem_horde, pillagers).
4. One "cleared" ring fight with 0 kills and one invalid: skeletons vanish sometimes; find out why.


## Round 2 (branch combat-climb, run at the same time as round 3)
1. **Fists from the pillar** (skills.towerFight): swing at the held item's pace (swingCooldown: 270 ms for a
   fist, was 650 ms for everything but axes) and hit the most hurt mob in reach first (blows spread round the
   crowd killed none: 168 damage dealt, 2 of 10 zombies dead).
   horde10 none: 0 and 2 kills (baseline) -> 3 kills (cooldown only) -> 7/10 kills, 0 damage (both). KEPT.
   On the ground with no weapon he already punches (horde5 none cleared). Still times out at horde10/20 with
   fists: 1 damage a hit is 200-400 hits.
2. **Skeleton ring: shield corner** (skills.shieldCorner, skills.archersAround, combat.js branch): 3+ archers in
   sight from more than a third of the way round and a shield in the off hand -> sprint out of the ring through
   the widest gap / away from them, slide along the wall into a corner, stand with the shield up turned to the
   middle of them, hit what comes in reach, eat when hurt with nothing in reach. They then shoot into each other.
   - v1 (as above): iron 0/2, diamond 1/1 (cleared, 6 kills, the rest killed each other). He first ran at a
     skeleton (the ring is summoned one by one) and was at 7 health before the corner.
   - v2 (+ meleeFight stops when archers ring the bot): iron 0/2, diamond 0/1. The `unstuck` mode took him out of
     the corner ("I'm stuck!") every few seconds.
   - v3 (+ unstuck paused during the stand, corner retry 1 s): iron 1/3, diamond 2/3 (baseline 0/1 and 0/1, and
     0/5 over all armed tiers). KEPT.
   Still losing: health falls during the run to the corner (iron), and when the stand ends self_preservation's
   "too hurt, getting away" sends him back across the open.

Regression pass (1 repeat, `regress_r2`; the full core suite did not fit in the round): horde10 none 7/10 kills
0 dmg, iron and diamond cleared; horde20 none 14/20 kills 0 dmg, iron and diamond cleared 0 dmg; creeper_skeleton
iron and diamond cleared, none timed out. No regressions seen. The corner branch needs 3+ archers and a shield, so
the zombie scenarios cannot reach it.

Clips (round 2, on the Mini in ~/red/minecraft/arena-videos/): red_skeleton_ring_diamond_r2.mp4 (cleared, 8.4
health left), red_skeleton_ring_diamond_r2_died.mp4 (the run before it, died: the 1-in-3), red_horde10_none_r2.mp4.

Next: the run to the corner (iron loses most health there: shield up while backing out, or cobblestone cover),
and keep self_preservation from sending him back into the open once he is in the corner.

## Round 4 (2026-12-21)

### Merge
combat-climb-r3 merged into combat-climb. Skeleton ring: with 12+ blocks to build with (and RED_RING_DOOR not 0) the wall-in (r3) answers; with none the run to a corner (r2, archersAround) does. The pillar fight: scored choice with fists or picker=score, else the most hurt in reach first (r2).

## Climb phase 1: the auto-research loop's structure (2026-12-21)

Built (README.md, "The auto-research loop"): batch files + schema (`batches/`, `batch.schema.json`), RED's fight
settings read from `RED_BATCH_SETTINGS` (`src/agent/fight/settings.js`; defaults = the constants of 1a895b1 =
batch `reference`; behaviour unchanged with them: same code_hash inputs, every replaced constant has its old value),
`src/agent/fight/{targeting,reflexes,tactics}.js` entry points, the trial suite (`suite.json` 2026-12-21.1: **3036
trials** after pruning, 5 min each, 3 repeats = 9108 fights a full batch), the companion bot (`companion.js`:
TalonSim<k>, hiding / novice / average / skilled), the trials.jsonl / meta.json contract, harness_hash +
`harness.lock` (8357c88ceed3a55d), `north-star.json` + `score.js` (difficulty-weighted batch score, paired
comparison with a 95% CI and a regression list), stages screen / full / exam.

Throughput: 6 arenas with the companion, 5-minute cap: **~150 fights/hour** (screen run, memory_pressure free
60-73%; 8 arenas would fit). A full batch (9108 fights) is ~60 h at 6 arenas; one repeat of the suite ~20 h; a
screen (50) ~20 min.

Time scale: `--time-scale 2` FAILS. Same 4 cells x 4 seeds (horde10 iron, creeper_skeleton iron, skeleton_ring
diamond, horde20 diamond; open, blocks, no companion): 1x 16/16 valid (ring: 2 died, 2 timeouts at 8-14 kills;
the rest cleared); 2x: 8 of 16 ended `agent_left` (RED's agent loses its MindServer socket mid-fight under the
scaled clock: socket.io's heartbeat timers) and the ring never got going. Not used; all runs are 1x. Fix for later:
keep socket.io's timers on the real clock in timescale.mjs.

Reference batch, stage screen (50 trials, stratified: the reference had no scores yet), 1 repeat, 1x:
cleared 23, died 15, timeout 9, invalid 3 (one horde clear, and two fights spoilt when a second bulk run was
started on the same arena slots by mistake; marked invalid with `invalid_reason`). RED survived 32/47, killed
145/335 mobs. Companion survived: hiding 11/12, skilled 8/12, average 3/3, novice 2/11. RED hit the companion 0
times. **Score 0.306** difficulty-weighted (0.529 unweighted) over 47 trials. Stage full: not started (the 6-min
attempt clashed with the screen's last fights and was stopped). Next: run `--stage full` for the reference
(the difficulty baseline; screen picks the 50 hardest by it once it has them).

Not done: physically moving the fight code into src/agent/fight/ (entry points only); knobs with no code behind
them yet (kiting distance, strafing, break line of sight, charge archers, engage distance); the time-scale fix.

## Climb phase 2 (2026-12-21, branch combat-climb-p2, NOT merged: work in progress)

- Time scale rework (timescale.mjs): the clock follows the server's world age from update_time; socket.io / engine.io /
  ws / minecraft-protocol timers stay on the real clock (chosen by the caller's stack); MindServer gets a long
  pingTimeout under a scale (engine.io-client checks Date.now() against its ping deadline); bulk.js paces /tick rate
  on MSPT (raise under 60% of the tick budget, back off over 90%); client_tick_end after each physics tick when
  RED_TICK_END=1 (mineflayer 4.39 lacks it). NOT VALIDATED: the first 5x try on mbp-boss broke before any fight:
  every runner said "RED<k> did not join"; RED's agent died with EADDRINUSE on its MindServer port (8131..). Some
  of that came from orphan main.js left by an earlier launch that failed (no node on the non-login SSH PATH);
  after killing them the second try failed the same way within seconds, cause not found. Also: the runner itself is
  on the scaled clock, so agent.js's 150 s join deadline is 30 s real at 5x (to fix: real-clock deadlines in the
  harness). 1x baseline for the check: results/ts1x (16 fights, 4 cells x 4 seeds).
- coord.js + workers.json: coordinator for the Mini (SSH out only, chunks of trial_ids via bulk.js --only-file,
  per-worker gate, hand-back on drop-out / owner back, merge into the primary's trials.jsonl by trial_id+seed+repeat,
  meta.json rewritten at the end). Syntax-checked only; never run. mbp14 not provisioned (~/red-arena absent; Talon
  was using it: idle 108 s at 15:36). These change locked files: harness_hash will change (--rehash) when merged.
- Not done: reference batch at stage full; moving the fight code into src/agent/fight/.

## Climb phase 2b (2026-12-21, merged into combat-climb)

### 2a's "RED<k> did not join" at 5x: two causes
1. **Wrong node.** 2a launched with `/opt/homebrew/bin/node` (node 24 on mbp-boss). node_modules' `gl` is built for
   node 22 (ABI 127): RED's agent process dies with ERR_INTERNAL_ASSERTION loading prismarine-viewer ->
   node-canvas-webgl, right after "MC server found". server.sh and every earlier run used `/opt/homebrew/opt/node@22`.
   Every launch (coord.js, scripts) now uses node@22 by absolute path.
2. **The port clash that followed.** `await agent.start()` sat outside run.js's try: a failed join exited the runner
   without stopping RED's main.js (its own process group), which kept the slot's MindServer port (813k); bulk.js
   restarted the runner and every new main.js died on EADDRINUSE, within seconds. Fixed: a failed start (RED,
   watcher, companion) or any unhandled error shuts the runner down; before a start agent.js kills the process group
   recorded for its slot (only if it is still main.js / init_agent.js) and waits for the port; bulk.js gives a
   runner up after 3 failures inside 3 minutes or 12 in all (no endless restarts).
Also: the harness's own waits are on the real clock under a scale (join 150 s, command reply 15 s, reset / kit /
death-message / poll waits); the fight cap stays 5 minutes of **game** time; bulk.js sets the server back to 20 TPS
at the end; `--kind test` marks validation batches (meta.kind).

### Time-scale validation (mbp-boss, 6 arenas, same seeds as the 1x runs)
Check A (seed set ts1x: horde10 iron, horde20 diamond, skeleton_ring diamond, creeper_skeleton iron; open, blocks,
no companion; 4 seeds = 16 fights). 1x = results/ts1x (phase 1, 2026-12-21 14:59, still on disk: same code at 1x).
| speed | survived | kills | dmg taken | horde10 | horde20 | ring (surv, kills) | creeper | fights/h (16-fight run) | tick rate / MSPT |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1x | 14/16 | 161/208 | 224 | ccct 7.5 | cccc 20 | ddtt 2/4, 11.3 | cccc | 89 | 20 |
| 2x | 12/16 | 170/208 | 200 | cccc 10 | cccc 20 | dddd 0/4, 10.5 | cccc | 528 | 40 / 7.2 |
| 5x | 15/16 | 170/208 | 122 | ccct 7.5 | cccc 20 | cctd 3/4, 13.0 | cccc | 352 | 100 / 2.3 |
| 10x | 16/16 | 176/208 | 141 | ccct 7.5 | cccc 20 | tttt 4/4, 15.0 | cccc | 687 | 200 / 1.9 |
| 15x | 12/16 | 145/208 | 166 | ccdt 6.3 | cccc 20 | ddtt 2/4, 8.8 | cdcc | 912 | 300 / 1.3 |
| 20x | 14/16 | 138/208 | 159 | cctc 7.5 | cccc 20 | ddtt 2/4, 5.8 (dealt 75 vs 178) | cccc | 1105 | 400 / 1.1 |
Fight lengths in game seconds match 1x at every speed (horde20 44-46 s, creeper 19-25 s, horde10 95-102 s).

Check B (seed set tsx: skeleton_ring diamond + horde10 iron with the novice and the skilled companion; 4 seeds = 12):
| speed | ring (surv, kills) | novice: RED / companion survived, companion dmg | skilled: RED / companion survived, companion dmg | RED hit companion |
| --- | --- | --- | --- | --- |
| 1x | ttdt 3/4, 9.0 | 4/4 / 1/4, 32.5 | 4/4 / 3/4, 17.0 | 0 |
| 5x | see tsx5x (dt + 2 more) | 4/4 / 1/4, 31.9 | 4/4 / 3/4, 14.9 | 0 |
| 10x | dttt 3/4, 4.3 | 4/4 / 1/4, 31.9 | 4/4 / 3/4, 15.4 | 0 |

**Verdict: 10x is the default** (workers.json time_scale 10). At 5x and 10x the zombie, creeper and companion cells
match 1x (the same outcome pattern seed for seed in horde10, the same companion survival, companion damage within
2 points). 15x and 20x do not: deaths in cells that never die at 1x (horde10, creeper at 15x), and at 20x the ring
kills fall to half (5.8 vs 11.3, damage dealt 75 vs 178). The ring is the noisy cell: over 8 seeds 10x kills 9.6 vs
1x 10.1, survival 7/8 vs 5/8 (n too small to call; 2x gave 0/4). Watch the ring cells first when reading the
10x reference. Not checked: endermen / blazes / ghast / wither at speed, terrain other than open.

### mbp14
Gate open at 15:47 (AC, idle 16 min, 71% free). Provisioned ~/red-arena (Paper server copied from mbp-boss, the
repo, node_modules copied), `brew install openjdk@21 node@22`: brew upgraded shared libraries on the way
(simdjson 5.0.5 -> 5.5.0, plus zstd, lz4, sqlite, xz, openssl@3, harfbuzz, ...), which broke Talon's
/opt/homebrew/bin/node 26 (libsimdjson.34 gone from the opt link). Put back at once (opt/simdjson -> 5.0.5; node 26
runs). The node@22 bottle wants libsimdjson.39, which neither version has: node@22 does not run there, so mbp14 is
**off** (workers.json). Nothing runs on it.

## Climb loop (2026-12-21 night)
`loop.js` + `worker-guard.sh` / `worker-clean.sh` (README: "The overnight loop"). No locked file changed:
harness_hash still 10520c22131a92cd. coord.js skips workers with `coord: false` (mini, mbp14: loop only).
Workers set up: the Mini (`~/red/arena-worker`: clone, node_modules and Paper server copied from mbp-boss,
portable Temurin 21.0.13.1; Homebrew node@22) and mbp14 (`~/red-arena`: portable Node 22.24.0 + Temurin 21, nothing
from Homebrew; /opt/homebrew/bin/node still v26.15.1 after). 2-trial tests (kind test): mini 2/2 fights, memory free
43% at the lowest (server + 2 arenas, heap 2G), swap flat; mbp14 2/2. Loop test (`--test`, looptest-0000/0001,
kind test): baseline screen, candidate screen, full, paired comparison, merge into mbp-boss's results, clean stop.

## Overnight capacity: fighen-vm 12 vCPU, fighen-mac on (2026-12-21 22:00-22:40)
Talon 9:57 PM: up to 75% of fighen (Linux) and fighen-mac at night. Paired tests: reference settings, kind test,
seed set `reference` repeat 0, compared seed for seed with mbp-boss's reference lines (10x, 6 arenas).
| worker / setup | trials | score vs mbp-boss | diff (95% CI) | fights/h (whole run) |
| --- | --- | --- | --- | --- |
| fighen-vm 11 arenas 5x (12 vCPU) | 66 | 0.525 vs 0.518 | +0.006 (-0.066..+0.079) | 971 |
| fighen-vm 7 arenas 5x (control) | 126 | 0.472 vs 0.562 | -0.090 (-0.139..-0.041) | 1172 |
| fighen-vm 11 arenas 5x | 126 | 0.495 vs 0.562 | -0.066 (-0.106..-0.027) | 1179 |
| fighen-vm 14 arenas 5x | 126 | 0.516 vs 0.560 | -0.044 (-0.091..+0.004) | 1267 |
| fighen-mac 3 arenas 10x | 66 | 0.522 vs 0.518 | +0.004 (-0.084..+0.092) | 747 |
| fighen-mac 3 arenas 10x | 126 | 0.517 vs 0.572 | -0.055 (-0.103..-0.007) | 889 |
| fighen-mac 4 arenas 10x | 126 | 0.541 vs 0.572 | -0.031 (-0.071..+0.009) | 1082 |
Same 126 seeds against each other: VM 14 vs 7 +0.041 (-0.015..+0.096), 11 vs 7 +0.025, mac 4 vs VM 11 +0.035, mac 3 vs
VM 11 +0.008: more arenas cost nothing, and every re-run (two machines, both speeds) is 0.03-0.09 under mbp-boss's
reference lines on those 126 seeds (golem_horde -0.2 to -0.3 everywhere), while 66 other seeds match. Either the reference
lines run a little high there or 10x on mbp-boss differs; watch it: screens compare loop runs with loop runs, but a full
is paired with the reference (mbp-boss only) until the first new incumbent, so full chunks on fighen-vm / fighen-mac would
lean against a candidate (conservative: fewer, not false, incumbents).
fighen-vm: 12 vCPU / 18 GiB (red-arena-up.sh; was 8 / 12), balloon free-page-reporting (raw.qemu.conf: without it qemu kept
every page the guest ever touched: 7.7 GB RSS with 0.6 GB used), 14 arenas, heap 4G; peak VM load 7.5, 8 GB used; host
load1 <= 7.4, MemAvailable >= 9.8 GB (gate now load1 > 14 / < 4 GB). fighen-mac: ~/red-arena (Node 22.24.0, Temurin
21.0.13.1, Paper from mbp14's copy, fresh RCON password); 4 arenas 10x heap 2G: memory free >= 53%, CPU idle >= 54%, swap
flat; FIGHEN's node (/opt/homebrew/bin/node v26.14.0) and node processes unchanged. loop.js re-reads workers.json
between chunks (README).
