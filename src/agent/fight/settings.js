// RED's fight settings: what a batch of the combat hill climb may change (tests/arena/batch.schema.json).
// Read once, when the bot's process starts, from the file named by RED_BATCH_SETTINGS (a batch file,
// tests/arena/batches/<batch>.json); every key it leaves out keeps the default below. The defaults are the values
// the fighting code had as constants before (2026-12-21, commit 1a895b1): batch "reference".
// The old switches by environment variable (RED_TARGET_PICKER, RED_RING_DOOR=0, RED_ISTACK=1, RED_SHIELD_REFLEX=1)
// still set the defaults, so a run without a batch file behaves as before; a batch file overrides them.

import { readFileSync, readdirSync, existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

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

// (lab) Option pieces: every option in tests/arena/options/<piece>.json gets its default here (always "off" / "v1"),
// so a batch that does not mention a piece's options fights exactly as before. Core keys are never overwritten; the
// files are checked by tests/arena/suite.js (loadOptions) and lab.js, a file that does not parse is skipped.
export const OPTIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../tests/arena/options');
export const OPTIONS = []; // [{path, default, piece}]
if (existsSync(OPTIONS_DIR)) for (const n of readdirSync(OPTIONS_DIR).filter(n => n.endsWith('.json')).sort()) {
    try {
        const doc = JSON.parse(readFileSync(path.join(OPTIONS_DIR, n), 'utf8'));
        for (const o of doc.options ?? []) {
            const p = String(o.path).split('.');
            if (p.length < 2 || !/^[a-z0-9-]+$/.test(doc.piece ?? '')) continue;
            let x = DEFAULTS;
            for (const k of p.slice(0, -1)) { if (x[k] !== undefined && (typeof x[k] !== 'object' || x[k] === null)) { x = null; break; } x = x[k] ??= {}; }
            if (!x || p.at(-1) in x) continue; // a core value: left as it is
            x[p.at(-1)] = o.default;
            OPTIONS.push({ path: o.path, default: o.default, piece: doc.piece });
        }
    } catch (err) { console.error(`fight options ${n}: ${err.message}; skipped`); }
}

function merge(base, over) {
    if (!over || typeof over !== 'object' || Array.isArray(over)) return over ?? base;
    const out = { ...base };
    for (const [k, v] of Object.entries(over)) out[k] = base && typeof base[k] === 'object' && !Array.isArray(base[k]) ? merge(base[k], v) : v;
    return out;
}

/** The defaults with a batch file's settings over them (the file's "settings" key, or the file itself). */
export function resolveSettings(batch = null) {
    const s = batch?.settings ?? batch ?? {};
    return merge(DEFAULTS, Object.fromEntries(Object.keys(DEFAULTS).map(k => [k, s[k]]))); // target, reflexes, tactics (+ a piece's own top-level group)
}

let batch = null;
if (env.RED_BATCH_SETTINGS) {
    try { batch = JSON.parse(readFileSync(env.RED_BATCH_SETTINGS, 'utf8')); }
    catch (err) { console.error(`RED_BATCH_SETTINGS ${env.RED_BATCH_SETTINGS}: ${err.message}; fighting on the defaults`); }
}
/** The settings this process fights with. */
export const S = resolveSettings(batch);
export const BATCH_NAME = batch?.batch ?? (batch ? 'unnamed' : 'reference');
