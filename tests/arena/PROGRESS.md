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
