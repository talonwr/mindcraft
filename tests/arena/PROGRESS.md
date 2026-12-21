# Combat hill climb: progress

Survival = the fight ended without RED dying (cleared or time up). Seeds are per scenario and repeat, so every
version meets the same spawns. Numbers from `results/<name>/runs.jsonl` on the MacBook Pro.

## Round 1 (2026-12-21): baseline
`--suite core --repeats 3 --name baseline`, stopped at 48/108 fights (repeat 0 of everything, repeat 1 of horde5
and horde10) so round 2 had time to work. Summary:
- horde5: won at every tier, both repeats.
- horde10: none timed out (0 and 2 kills: fists from the pillar top); wood and stone 1/2 (died on repeat 0).
- horde20: cleared at every armed tier with 0 damage. Not a spawn bug: spawns are seeded, uniform at 11-17 blocks
  all round. RED builds a 3-block pillar (skills.towerFight, "Built up out of reach, fighting from the top") and the
  horde crowds its foot, where no zombie reaches him. To test ground fighting, a variant without the 32 cobblestone
  is needed (not done: scenarios.js was being changed by another worker at the time).
- skeleton_ring (20 skeletons, r=15): died at wood, stone, iron, diamond, netherite (none: timed out, 18 damage).
- creeper_skeleton, golem_horde: survived at every tier.

## Round 2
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
