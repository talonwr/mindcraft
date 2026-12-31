# The lab: four agents around the arena loop

Talon, 2026-12-22. RED's combat hill-climb becomes an agent-run research loop. Later (once it works here) the general
parts move to a new repo, talonwr/agent-laboratory, so any process can be optimized the same way.

## Machines (2026-12-30)

**Real time only (Talon, 2026-12-30).** Every fight runs at 1x, on studio with 40 arenas. Since 9 PM that day
Talon also lets the old M4 mini (`m4-mini`, 20 arenas; all day since 2026-12-31) run quick tests and mediums; no other machine fights. The
history up to that day was fought at 5x / 10x and is archived in `~/red/minecraft/arena-history-sped-20261230/` (state included).
It is never compared with a 1x fight: a sped-up fight's machine reads `studio@5x` (`workerOf`). The loop started again from a
fresh state (ids from loop-2000) on a new 1x reference; the old bests had to win their full against it again.

**Production first (`health.js`, 2026-12-30).** The Studio also runs Talon's services, so the loop keeps a health check running
beside it (every ~22 s: free CPU, memory, Postgres, five services' answer times; `results/loop/health.jsonl`). Four slow reads in
a row (about 90 s) stop the fights (`health.js` does it itself, also when the loop dies). The loop voids those since the last good
read and starts again once the Studio is well, one step down (`"health": { "steps": [40, 28, 19] }` in `workers.json`); a memory trip steps down too, and 6 hours without trouble
step back up. A trip at 19, or a third within an hour, rests the lab 2 hours. 3 minutes without reads stops the fights too, without a step.
Arena counts per time are in the ledger (`arenas`): 40 vs 19 scored +0.022 (CI -0.014..+0.059), so read a close result across a step
with care. Force a trip: `touch results/loop/health-studio.json.force` (remove it after). Test: `node tests/arena/health-test.mjs`.

**One baseline for machines that score alike** (Talon, 2026-12-31). `"scores_as": "studio"` on a worker makes its fights count as studio's:
they pair with studio's, and the best's quick-test and medium baselines are fought once between them, by whichever is free. m4-mini has it: 1,921
of the same fights on both differed by -0.003 (CI -0.014..+0.008). Give it only to a worker measured like that, measure again when its
arenas, server or hardware change, and keep the entry of a retired one (its old fights need it). Full runs and exams stay on the primary.

**No arena waits for a chunk's slowest fight** (Talon, 2026-12-31). `pool.js` runs on each worker; the loop keeps at least two waiting fights an arena
there, from several chunks, and an arena that is done takes the next six fights of any of them. A code or `workers.json` change stops the
fights under way and fights them again; finished ones are kept. Tests: `node tests/arena/arena-pool-test.mjs`, `pool-test.mjs`.

The **primary** is **studio** (the Mac Studio that is also the Mini; at low priority so production comes
first). It is the only machine for full runs and exams, and runs smokes and replays in a separate checkout. Before it:
mbp-boss until 2026-12-29, then fighen-vm for a day. Both, and fighen-mac, are retired (Talon) and never contacted.
Where the rest of this file says fighen-vm for fulls, exams, smokes or replays, read studio. The other workers
(`workers.json`) run quick tests and mediums. Every worker's fights are merged on the Mini (`results/`), which holds the
whole history.

Fights are compared machine for machine, so nothing fought on an older primary is compared with studio. After a move each
group's best runs its full again on the new primary (`retest_best`) before any candidate's full is judged, and candidates' fulls
that were under way started over there. Fulls judged before keep their results (their `vs` was fought on mbp-boss too). Lines
with no `worker` stamp are old mbp-boss fights.

## Situation groups (Talon, 2026-12-22)

The suite is split into **groups** (`groups.json`, locked): melee-light-blocks (450 trials), melee-light-noblocks (450),
melee-heavy (900), archers (900), archers-bow (900: the archer fights with a bow and arrows in RED's kit), melee-light-blocks-bow (450), melee-light-noblocks-bow (450), melee-heavy-bow (900) (the bow toggle on every ground fight, Talon 2026-12-22), flyers (336; always a bow), 5,736 in all; every trial in exactly one. **Each group is a completely separate
climb**: its own best setup, screen (its 50 hardest trials, spread evenly over its enemy kinds), medium (its informative trials), full run (its trials x 3,
fighen-vm), exam, candidates, filler search and statistics. A setup is tested and judged only on its own group. The
machines are shared: the loop hands chunks to the groups by weighted round-robin, weighted toward the group whose best
loses the most north-star points per trial. Options and pieces are shared: any option can be tried in any group.
Combining the groups' best setups into RED's real fight code is not the lab's job (Red does it by hand, later).

## Roles

| Agent | Job | May | May not |
|---|---|---|---|
| **Tester** (in charge) | Optimizes the north star: decides what is tested next, one group per slate | read results, code and notes; research the web; reason; queue slates with `start_test` (one group each); pick which screened setups get full runs | write or edit any code or files; declare a winner (the statistics in code do that) |
| **Tactician** | Net new tactics: new moves behind new options | read everything; research; write new code and option files in his own worktree; run a smoke test; submit a piece; decline | edit existing code or options; touch the harness, scoring or suite; run full tests |
| **Designer** | Better versions of existing tactics and reflexes | same as Tactician, but his pieces are new *versions* of existing code (`<tactic>.version: v2`), never edits in place | same as Tactician |
| **Lab manager** | Keeps the test environment honest | read everything; check workers, machine bias, invalid or half-finished fights, speed validity, drift; pause and resume the loop; notes to Red on the board | change settings, code, slates or results |

Red stays above them: hires, fixes the infrastructure the lab manager reports, and tells Talon what matters.

## Words

- **Option**: one setting the loop can move (number, whole number, on/off, or a pick from a list), with a range and a
  default. Core options live in `batch.schema.json`; new ones come as **pieces**.
- **Piece**: a Tactician or Designer contribution: code under `src/agent/fight/pieces/<piece>/` plus an option file
  `tests/arena/options/<piece>.json` (path, type, range or list, default, one-line description, author, why). Its
  default is always "off" or "v1", so every setup that doesn't mention it fights exactly as before, and every past
  result stays valid.
- **Group**: one situation (groups.json) with its own climb. **Setup** (batch): one full set of option values, in one
  group. **Slate**: the setups the Tester queues in one go for ONE group (up to 25 quick tests, plus which screened
  setups of that group go to a medium or a full run).
- **Quick test** (screen): the group's 50 hardest trials, 1 fight each, spread over its enemy kinds: an even share of the
  50 per kind (the leftover to the kinds with the most trials), the hardest by the reference inside each kind. **Medium**: up to 300 of the group's trials the
  reference neither always wins nor always loses (its mean 0.1-0.9, spread over the scenarios, not the screen's), 1 fight
  each, on its own seed set (`climb-medium-1`), on any worker, machine-matched against the group's best's medium.
  **Full run**: all the group's trials x 3, on the primary (fighen-vm) only.
- Fights are reused: seeds depend only on the seed set, trial and repeat, so a setup with the same settings as an
  earlier one (in any group) starts with its fights; only the missing trials run.
- The path: screen pass -> `waiting` -> medium (the best passers first, at most 4 at once) -> pass (paired mean > 0,
  weighted > 0, 95% CI lower bound > -0.04) -> `waiting-full` -> full (the best medium first, at most 2 at once).
  A slate's `mediums: [ids]` sends screened setups to a medium; `fulls: [ids]` sends them straight to a full run.
- **Re-running the best's full** (2026-12-26): a slate with `"retest_best": true` (alone or with setups) runs the group's
  best's settings over the full again (all its trials x 3, on the primary, a new batch `how: retest-best` that reuses no old
  fight), ahead of every other full. When it is done its fights become the best's full (`full_batch`; the old one in
  `full_was`, the drift in the batch's `rerun` and a `best-full-rerun` event); fulls of the group that finish meanwhile
  wait and are judged against the new fights. One at a time per group. For a best whose full is older than a harness or
  arena fix (e.g. the reference's from 2026-12-22) or was fought on another machine (no common machine with the old
  full: no drift is measured, `n` is 0).
- **Re-running the best's quick baselines** (2026-12-28): `"retest_best": ["screen", "medium"]` (or `"screen"`, `"medium"`;
  `"full"` in the list = `true` above) runs the group's best's settings again on the current code for those stages: a new
  batch (`how: retest-baseline`, `status: baseline-rerun`, reusing no old fight) becomes at once the best's screen and / or
  medium baseline (`screen_batch` / `medium_batch`; the old ones in `screen_was` / `medium_was`). The loop fights it on every
  worker as extras (first in each worker's queue: the screen at once, the medium while a medium of the group is wanted);
  the group's quick tests and mediums wait for those fights on their machines and are judged against them. When a stage's
  fights are all in, its drift vs the old baseline is in the batch's `drift` and a `baseline-rerun-done` event. One at a
  time per group and stage. Needs the loop running a commit that knows it (state `features` has `retest-baseline`);
  lab.js refuses it otherwise. For a best whose screen / medium fights are older than a harness or arena fix (the
  reference's in archers, archers-bow, melee-heavy: 2026-12-23/24, before the arena-leak fix of 2026-12-25).
- **Medium baseline, three fights a trial** (2026-12-30): the best's medium is fought three times per trial and machine
  (extras with `copy` 1 and 2, same seeds) and averaged; candidates fight once. It narrows the noise of each difference by
  about 18%; at `medium-margin` 0 a setup that changes nothing still passes about half the time, by less.
  `--medium-baseline-fights 1` turns it off. Test: `node tests/arena/pool-test.mjs`.
- **Already tested**: a setup whose settings an earlier setup of the group had is refused unless `"retest": true`; one
  cancelled before its quick test gave a result does not count (2026-12-28).
- **Screen floor** (2026-12-28): in archers and archers-bow (loop.js `--screen-floor-groups`, default `archers,archers-bow`;
  `all` / `none`) the quick test skips trials the reference scores under 0.1 (`--screen-floor`), like the medium's 0.1-0.9
  rule: there the 50 hardest were 49 no-gear fights everyone scores ~0.02 on. The group's medium is picked again without the
  new screen's trials (still up to 300).
- A setup becomes its group's new best only by the existing rule, in code: full run vs the group's best, machine-matched,
  95% CI above 0, over the group's trials.

## The cycle (wakes come from the loop's events, not a clock)

1. The loop runs the Tester's slate. When the machines would go idle with nothing queued, the old random search fills
   in (marked `how: filler`), so no fight time is lost waiting for an agent.
2. **Slate done** (every quick test of it judged) or **full run done** -> event in `results/loop/events.jsonl`.
3. On a slate-done event, Tactician and Designer are woken together when all of these hold:
   - 10 or more slates since their last wake (the most often they can wake);
   - each of their merged pieces has been tried (in 3 or more quick tests, or one full run);
   - no submitted piece of theirs still waits for review.
   Each either submits one piece or declines with a one-line reason.
4. Once both have answered (or after 90 minutes), the Tester wakes. He reads what changed (results, new options),
   picks the group with the most to gain (`lab_status` without a group: `to_gain`, its queue, what was tried there) and
   queues the next slate for that group with `start_test`, each setup with a one-line reason.
5. The lab manager wakes every 2 hours and after every full run. It pauses the loop if results are being ruined, and
   leaves Red a note for anything to fix.

## A piece's path to the loop

1. Written in the agent's own git worktree of the mindcraft fork (branch `lab/<agent>`, from the newest combat-climb).
2. `lab_smoke`: about 10 fights with the piece on, on fighen-vm in a separate checkout (arena slots 20-21, outside the
   loop's), must finish with no crash, no runner error and no golem hit.
3. `lab_submit`: checks (harness lock untouched; option file valid; defaults off; existing files only *added to*, for
   the Tactician; the Designer's rewrite is a new version file next to the old), then Critic reviews the diff. On
   approval it is rebased onto combat-climb and pushed; the loop picks the new code up between chunks.
4. The Tester sees the new option in `lab_options` (marked new, untried) and decides when to try it.
5. A Designer version that wins and becomes the best: the old version is removed later, as cleanup, once nothing in
   the queue uses it.

## Tools

All lab logic lives in `tests/arena/lab.js` (a CLI with JSON output, portable to agent-laboratory). The agents reach it
through MCP tools (services/agent `pieces/channels/lab-mcp.ts`), each agent only its own set:

| Tool | Tester | Tactician / Designer | Lab manager |
|---|---|---|---|
| `lab_status`: per group (best, its full score, loss per trial, to_gain, queue), or one group's detail with `group` | yes | yes | yes |
| `lab_results`: one setup vs another, machine-matched, broken down by scenario, terrain, gear, companion | yes | yes | yes |
| `lab_options`: every option, its range, default, origin, and how it has done | yes | yes | yes |
| `lab_history`: recent setups, what changed, quick-test and full-run results | yes | yes | yes |
| `lab_fights`: one setup's fights, the worst first (score, outcome, kills, health, death cause, hits taken by, worker, seed) | yes | yes | yes |
| `lab_replay`: one fight again on fighen-vm with a timeline, a text summary, 4-8 still frames and the video (README: Replays) | yes | yes | yes |
| `start_test`: queue a slate for one group (`group` required) | yes | | |
| `lab_smoke`, `lab_submit`, `lab_decline` | | yes | |
| `lab_health` (with the exam results), `lab_pause`, `lab_resume` | | | yes |

Every reading tool takes an optional `group` (status, history, options: a short per-group summary without it; results,
fights, replay: a setup's own group). `node tests/arena/lab.js bests` (Red only, read-only) prints each group's best
settings and full-run score.

`node tests/arena/lab.js revert --group G --to <batch id|reference> --reason "..." [--by red|lab-manager]` (Red or the
lab manager; no MCP tool yet) puts a group's best back to an earlier one: a batch that was that group's best
(`was-incumbent`), or the reference. It writes `results/loop/requests/pending/<id>.json`; the loop takes it at its next
poll (outcome in `requests/done/<id>.json`): the group's best becomes that setup (its settings, its screen / medium / full
batches, since now, `was` = the reverted one), the ledger and events get `incumbent` with `reason: revert`, the reverted
batch becomes `was-incumbent` and its running screen / medium / full extras stop (its exam jobs run on). As after any
change of best, queued and running screens, mediums and fulls are judged against the restored best when they finish.
Setups already judged against the reverted best are judged again on the fights they have (only what the restored
best's machine-matched comparison lacks runs): a screen-passer waiting for its medium and a screen rejected in a slate
not yet done go back to `screening`; one waiting for its full whose medium was against the reverted best goes back to
`medium-running` (the earlier result stays in `rejudged`). Use it when a best turns out overfit (the exam in
`lab_health`); the loop itself never reverts.

## Guardrails

- The exam (held-out seeds, the group's trials x 1, on the primary only, every other chunk there while exams wait; both sides of a pair on the same machine, so a best examined on mbp-boss is examined again on fighen-vm when the next best is) runs for each group's new best and the best before it,
  queued by the loop itself; its lines stay in `exam.jsonl` and never feed the loop's keep / revert decision (only Red or the lab manager act on it, with `lab.js revert`). Only `lab_health` shows it
  (`exam: [{batch, vs, mean, ci, wmean, at}]`; a problem when the new best's CI upper bound is below 0), and an
  `exam-done` event wakes the lab manager. The Tester never sees it (status, history, results, options, `events --no-exam`).
- Locked files (harness, scenarios, suite, scorer, runner) change only by Red, re-locked on purpose.
- Nothing reaches the live RED (branch `harness`) without Talon.
- No Minecraft servers or bots on the Mini, ever. Smoke tests run on fighen-vm.
- Agents work on Talon's Claude subscription (Opus for Tester, Tactician, Designer; Sonnet for the lab manager).

## What becomes agent-laboratory later

- **Generic**: the four roles and their tools, slates, events and wake rules, the ledger, the statistics (paired,
  weighted, CI), the option registry, workers (windows, idle gates, guards, ephemeral VMs, machine-matched pairing),
  storage (files on disk now; a database adapter later).
- **Per problem**: run one trial, score it, the trial suite, the core options, where pieces' code lives.
