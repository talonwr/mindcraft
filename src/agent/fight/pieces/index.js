// (lab) Pieces: new tactics (Tactician) and new versions of existing ones (Designer), each under
// src/agent/fight/pieces/<piece>/index.js with its options in tests/arena/options/<piece>.json (tests/arena/LAB.md).
//
// A piece is ON when any of its options differs from its default in this process's settings (settings.js). Only ON
// pieces are loaded; with none on every hook below returns at once and the fight code runs exactly as before.
//
// A piece's index.js exports any of these (all optional):
//   install(bot)                       once, when the bot starts (reflexes.js installReflexes): physics-tick reflexes,
//                                      e.g. onTick from src/utils/tick.js
//   plan(agent, ctx)                   every combat round (combat.js work), before the built-in decisions; return a
//                                      plan {owner: 'aggression'|'self_defense'|'self_preservation', message, run: async () => {}}
//                                      to take the round, or null to leave it. ctx: {bot, now, defends, goes, flees, shooter, S, opt}
//   targetScore(bot, entity, score, ctx)  the score picker (skills.targetScore, target.method "score"): return the new score
//   versions: {'<tactic path>': {v2: fn, ...}}  the Designer's rewrites: what pick() returns for that version
// opt(path) reads any setting ('tactics.strafe.distance'); S is the whole resolved settings object.
//
// The Designer's switch: one call site wrapped once, e.g. `pick('tactics.pillar_up', skills.towerFight)(bot)`:
// with tactics.pillar_up.version "v1" (the default) it is the old function itself.
import { S, OPTIONS } from '../settings.js';

const get = (p) => p.split('.').reduce((x, k) => x?.[k], S);
export const opt = get;
/** The pieces whose options are not all at their defaults in this process. */
export const ON = [...new Set(OPTIONS.filter(o => JSON.stringify(get(o.path)) !== JSON.stringify(o.default)).map(o => o.piece))];
export const anyOn = ON.length > 0;

let loaded = []; // [{piece, mod}]
let loading = null;
/** Loads the ON pieces once (dynamic import, so nothing is loaded at all when none is on). */
export function load() {
    if (!anyOn) return Promise.resolve(loaded);
    return loading ??= Promise.all(ON.map(async piece => {
        try { return { piece, mod: await import(`./${piece}/index.js`) }; }
        catch (err) { console.error(`(lab) piece ${piece}: ${err.message}`); throw err; } // on but broken: the fight must not run as if it were off
    })).then(l => (loaded = l));
}

/** reflexes.js: once per bot. */
export function install(bot) {
    if (!anyOn) return;
    load().then(l => { for (const { piece, mod } of l) if (mod.install) try { mod.install(bot, { S, opt }); } catch (err) { console.error(`(lab) ${piece}.install: ${err.message}`); } })
        .catch(() => process.exit(3)); // a piece switched on that does not load: the run is not what the batch says
}

/** combat.js: a piece's plan for this round, or null. */
export async function plan(agent, ctx) {
    if (!anyOn) return null;
    await load();
    for (const { piece, mod } of loaded) if (mod.plan) { const p = await pick(`tactics.${piece}_exit`, pick(`tactics.${piece}`, mod.plan))(agent, { ...ctx, S, opt }); if (p) return p; } // a piece's plan has versions too (tactics.pillbox.version; over it tactics.pillbox_exit.version)
    return null;
}

/** skills.targetScore: the score after every on piece's say. */
export function targetScore(bot, entity, score) {
    if (!anyOn) return score;
    for (const { mod } of loaded) if (mod.targetScore) score = mod.targetScore(bot, entity, score, { S, opt });
    return score;
}

/** The Designer's version switch: the function for `${path}.version` (v1 = the one given). */
export function pick(path, v1) {
    const v = get(`${path}.version`);
    if (!anyOn || v === undefined || v === 'v1') return v1;
    for (const { mod } of loaded) { const f = mod.versions?.[path]?.[v]; if (f) return f; }
    throw new Error(`(lab) ${path}.version ${v}: no piece provides it (not loaded yet?)`);
}
