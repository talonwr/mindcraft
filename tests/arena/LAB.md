# The lab: four agents around the arena loop

Talon, 2026-12-22. RED's combat hill-climb becomes an agent-run research loop. Later (once it works here) the general
parts move to a new repo, talonwr/agent-laboratory, so any process can be optimized the same way.

## Roles

| Agent | Job | May | May not |
|---|---|---|---|
| **Tester** (in charge) | Optimizes the north star: decides what is tested next | read results, code and notes; research the web; reason; queue slates with `start_test`; pick which screened setups get full runs | write or edit any code or files; declare a winner (the statistics in code do that) |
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
- **Setup** (batch): one full set of option values. **Slate**: the setups the Tester queues in one go (up to 25 quick
  tests, plus which screened setups go to a full run).
- **Quick test** (screen): 50 hard trials, 1 fight each. **Medium**: ~300 trials the reference neither always wins nor
  always loses (its mean 0.1-0.9, spread over the scenarios, not the screen's), 1 fight each, on its own seed set
  (`climb-medium-1`), on any worker, machine-matched against the best's medium. **Full run**: all 3,036 trials x 3, on
  mbp-boss only.
- The path: screen pass -> `waiting` -> medium (the best passers first, at most 4 at once) -> pass (paired mean > 0,
  weighted > 0, 95% CI lower bound > -0.04) -> `waiting-full` -> full (the best medium first, at most 2 at once).
  A slate's `mediums: [ids]` sends screened setups to a medium; `fulls: [ids]` sends them straight to a full run.
- A setup becomes the new best only by the existing rule, in code: full run vs the best, machine-matched, 95% CI above 0.

## The cycle (wakes come from the loop's events, not a clock)

1. The loop runs the Tester's slate. When the machines would go idle with nothing queued, the old random search fills
   in (marked `how: filler`), so no fight time is lost waiting for an agent.
2. **Slate done** (every quick test of it judged) or **full run done** -> event in `results/loop/events.jsonl`.
3. On a slate-done event, Tactician and Designer are woken together when all of these hold:
   - 10 or more slates since their last wake (the most often they can wake);
   - each of their merged pieces has been tried (in 3 or more quick tests, or one full run);
   - no submitted piece of theirs still waits for review.
   Each either submits one piece or declines with a one-line reason.
4. Once both have answered (or after 90 minutes), the Tester wakes. He reads what changed (results, new options) and
   queues the next slate with `start_test`, each setup with a one-line reason.
5. The lab manager wakes every 2 hours and after every full run. It pauses the loop if results are being ruined, and
   leaves Red a note for anything to fix.

## A piece's path to the loop

1. Written in the agent's own git worktree of the mindcraft fork (branch `lab/<agent>`, from the newest combat-climb).
2. `lab_smoke`: about 10 fights with the piece on, on mbp-boss in a separate checkout (arena slots 20-21, outside the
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
| `lab_status`: the best setup, queue, workers, rate, recent events | yes | yes | yes |
| `lab_results`: one setup vs another, machine-matched, broken down by scenario, terrain, gear, companion | yes | yes | yes |
| `lab_options`: every option, its range, default, origin, and how it has done | yes | yes | yes |
| `lab_history`: recent setups, what changed, quick-test and full-run results | yes | yes | yes |
| `lab_fights`: one setup's fights, the worst first (score, outcome, kills, health, death cause, hits taken by, worker, seed) | yes | yes | yes |
| `lab_replay`: one fight again on mbp-boss with a timeline, a text summary, 4-8 still frames and the video (README: Replays) | yes | yes | yes |
| `start_test`: queue a slate | yes | | |
| `lab_smoke`, `lab_submit`, `lab_decline` | | yes | |
| `lab_health` (with the exam results), `lab_pause`, `lab_resume` | | | yes |

## Guardrails

- The exam (held-out seeds, the whole suite x 1, mbp-boss only) runs for each new best and the best before it, queued
  by the loop itself; its lines stay in `exam.jsonl` and never feed a keep / revert decision. Only `lab_health` shows it
  (`exam: [{batch, vs, mean, ci, wmean, at}]`; a problem when the new best's CI upper bound is below 0), and an
  `exam-done` event wakes the lab manager. The Tester never sees it (status, history, results, options, `events --no-exam`).
- Locked files (harness, scenarios, suite, scorer, runner) change only by Red, re-locked on purpose.
- Nothing reaches the live RED (branch `harness`) without Talon.
- No Minecraft servers or bots on the Mini, ever. Smoke tests run on mbp-boss.
- Agents work on Talon's Claude subscription (Opus for Tester, Tactician, Designer; Sonnet for the lab manager).

## What becomes agent-laboratory later

- **Generic**: the four roles and their tools, slates, events and wake rules, the ledger, the statistics (paired,
  weighted, CI), the option registry, workers (windows, idle gates, guards, ephemeral VMs, machine-matched pairing),
  storage (files on disk now; a database adapter later).
- **Per problem**: run one trial, score it, the trial suite, the core options, where pieces' code lives.
