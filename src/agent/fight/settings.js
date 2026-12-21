// RED's fight settings: what a batch of the combat hill climb may change (tests/arena/batch.schema.json).
// Read once, when the bot's process starts, from the file named by RED_BATCH_SETTINGS (a batch file,
// tests/arena/batches/<batch>.json); every key it leaves out keeps the default below. The defaults are the values
// the fighting code had as constants before (2026-12-21, commit 1a895b1): batch "reference".
// The old switches by environment variable (RED_TARGET_PICKER, RED_RING_DOOR=0, RED_ISTACK=1, RED_SHIELD_REFLEX=1)
// still set the defaults, so a run without a batch file behaves as before; a batch file overrides them.

import { readFileSync } from 'fs';

const env = process.env;
export const DEFAULTS = {
    target: {
        method: env.RED_TARGET_PICKER ?? 'nearest', // nearest | score (skills.targetScore)
        weights: { harm: 1, blows_to_kill: 1, distance: 1, sweep: 1, keep_current: 1 }, // used by method "score"
    },
    reflexes: {
        retreat_health: 8,          // below this he breaks off and gets away (when he can)
        retreat_health_running: 5,  // the same while already running from it
        eat_health: 12,             // eats to heal at or below this health...
        eat_food_below: 18,         // ...when the hunger bar is below this
        flee_distance: 20,          // "I'm dying": how far self_preservation runs
        crit_jump_from_ms: 330,     // a jump for a critical hit leaves the ground this long before the blow is ready...
        crit_jump_until_ms: 120,    // ...and no later than this before it
        crit_jump_max_dist: 3.9,    // only with the enemy this close (it is in reach when he lands)
        sprint_outside: 3.6,        // the last blocks into melee are sprinted down to this distance
        rush_archer_from: 20,       // an archer is rushed under direct control from this far (no shield)
        chase_harmless_from: 12,    // an animal is run at under direct control from this far
        shield_block: false,        // melee block reflex: shield up between swings at a walker in reach
        shield_drop_ms: 250,        // ...lowered this long before the next blow
        shield_threat_range: 2.7,   // ...a walker this close counts as about to hit
    },
    tactics: {
        pillar_up: { on: true, min_threat: 3, min_threat_armoured: 4.5, armoured_points: 12, min_blocks: 3 },
        wall_in: { on: env.RED_RING_DOOR !== '0', min_archers: 3, min_blocks: 12 },
        corner_run: { on: true, min_archers: 3 },
        istack: { on: env.RED_ISTACK === '1' },
        use_bow: { on: true },      // shoot flyers (ghast, blaze, phantom) with a bow
    },
};

function merge(base, over) {
    if (!over || typeof over !== 'object' || Array.isArray(over)) return over ?? base;
    const out = { ...base };
    for (const [k, v] of Object.entries(over)) out[k] = base && typeof base[k] === 'object' && !Array.isArray(base[k]) ? merge(base[k], v) : v;
    return out;
}

/** The defaults with a batch file's settings over them (the file's "settings" key, or the file itself). */
export function resolveSettings(batch = null) {
    const s = batch?.settings ?? batch ?? {};
    return merge(DEFAULTS, { target: s.target, reflexes: s.reflexes, tactics: s.tactics });
}

let batch = null;
if (env.RED_BATCH_SETTINGS) {
    try { batch = JSON.parse(readFileSync(env.RED_BATCH_SETTINGS, 'utf8')); }
    catch (err) { console.error(`RED_BATCH_SETTINGS ${env.RED_BATCH_SETTINGS}: ${err.message}; fighting on the defaults`); }
}
/** The settings this process fights with. */
export const S = resolveSettings(batch);
export const BATCH_NAME = batch?.batch ?? (batch ? 'unnamed' : 'reference');
