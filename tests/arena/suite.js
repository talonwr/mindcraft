// The climb's plumbing: the trial suite (suite.json) expanded and pruned, seeds, the screen stage, batch files
// checked against batch.schema.json, and the hashes (harness_hash over the locked files, code_hash over the
// fight code + settings). Locked: changing this file changes harness_hash.

import { readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { createHash } from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';

export const here = path.dirname(fileURLToPath(import.meta.url));
export const repo = path.join(here, '../..');
export const SUITE = JSON.parse(readFileSync(path.join(here, 'suite.json'), 'utf8'));
const KEYS = ['enemies', 'gear', 'terrain', 'blocks', 'companion'];

/** Every trial of the suite after pruning: [{trial_id, scenario, tier, env, blocks, companion}] in a fixed order. */
export function trials(suite = SUITE) {
    const D = suite.dimensions, out = [];
    for (const enemies of D.enemies) for (const gear of D.gear) for (const terrain of D.terrain) for (const blocks of D.blocks) for (const companion of D.companion) {
        const t = { enemies, gear, terrain, blocks, companion };
        if (suite.prune.some(rule => KEYS.every(k => !rule[k] || rule[k].includes(t[k])))) continue;
        out.push({ trial_id: [enemies, gear, terrain, blocks, companion].join('|'), scenario: enemies, tier: gear, env: terrain, blocks: blocks === 'blocks', companion });
    }
    return out;
}

// ---------------- situation groups (groups.json; Talon 2026-12-22) ----------------
// Each group is a separate hill-climb (loop.js): its own best setup, screen, medium, full run and exam. A group is a
// filter over suite.json's dimensions (a dimension it leaves out matches every value); every trial is in exactly one.
// Locked (harness_hash): what a group's setups are judged on is not the agents' to move.
export const GROUPS = JSON.parse(readFileSync(path.join(here, 'groups.json'), 'utf8'));
export const groupNames = () => GROUPS.groups.map(g => g.group);
const groupHits = (trial_id) => { const p = trial_id.split('|'); return GROUPS.groups.filter(g => KEYS.every((k, i) => !g[k] || g[k].includes(p[i]))); };
/** The group a trial belongs to (throws when it is in none or in more than one: groups.json is broken). */
export function groupOf(trial_id) {
    const h = groupHits(trial_id);
    if (h.length !== 1) throw new Error(`groups.json: trial ${trial_id} is in ${h.length ? h.map(g => g.group).join(' and ') : 'no group'}`);
    return h[0].group;
}
/** The suite's trials of one group, in suite order. */
export function groupTrials(name, all = trials()) {
    if (!groupNames().includes(name)) throw new Error(`no group ${name} (groups.json: ${groupNames().join(', ')})`);
    return all.filter(t => groupOf(t.trial_id) === name);
}
/** {counts: {group: n}, total, problems: [...]}: every trial in exactly one group. */
export function checkGroups(all = trials()) {
    const counts = Object.fromEntries(groupNames().map(g => [g, 0])), problems = [];
    for (const t of all) { const h = groupHits(t.trial_id); if (h.length !== 1) problems.push(`${t.trial_id}: in ${h.length ? h.map(g => g.group).join(' and ') : 'no group'}`); else counts[h[0].group]++; }
    for (const [g, n] of Object.entries(counts)) if (!n) problems.push(`${g}: no trials`);
    return { counts, total: all.length, problems };
}

/** A seed: short hex of the seed set, trial and repeat. Fresh per batch (seed set = batch name) unless given. */
export const seedOf = (seed_set, trial_id, repeat) => createHash('sha256').update(`${seed_set}|${trial_id}|${repeat}`).digest('hex').slice(0, 12);

const sha = (files) => {
    const h = createHash('sha256');
    for (const f of files) { h.update(path.relative(repo, f)); h.update('\0'); h.update(readFileSync(f)); h.update('\0'); }
    return h.digest('hex').slice(0, 16);
};
const walk = (dir) => readdirSync(dir).flatMap(n => { const p = path.join(dir, n); return statSync(p).isDirectory() ? walk(p) : [p]; }).sort();

/** The locked files: the harness, scenarios and suite, scorer, runner, server scripts, companion bot. */
export const LOCKED = ['run.js', 'bulk.js', 'agent.js', 'config.js', 'observer.js', 'rcon.js', 'scenarios.js', 'environments.js', 'companion.js',
    'suite.js', 'suite.json', 'groups.json', 'score.js', 'batch.schema.json', 'server.sh', 'timescale.mjs', 'red_modes.json'];
export const harnessHash = () => sha(LOCKED.map(f => path.join(here, f)));
export const LOCK_FILE = path.join(here, 'harness.lock');
export const expectedHarnessHash = () => existsSync(LOCK_FILE) ? readFileSync(LOCK_FILE, 'utf8').trim() : null;

/** The fight code a batch may change (src/agent/fight/** and the modules it still points into) and the resolved settings. */
export function codeHash(settings) {
    const files = [...walk(path.join(repo, 'src/agent/fight')), ...['library/skills.js', 'combat.js', 'modes.js', 'reflexes.js'].map(f => path.join(repo, 'src/agent', f))];
    const h = createHash('sha256').update(sha(files)).update(JSON.stringify(settings));
    return h.digest('hex').slice(0, 16);
}

// ---------------- option pieces (the lab: tests/arena/options/<piece>.json) ----------------
// A piece adds options beyond batch.schema.json's core ones: {"piece": "<id>", "by": "tactician|designer", "why": "...",
// "options": [{"path": "tactics.strafe.on", "schema": {...}, "default": false, "description": "one line"}]}. A schema is
// {"type": "boolean"}, {"type": "integer"|"number", "minimum", "maximum"} or {"enum": [...]}. Defaults are "off": a boolean
// false, an enum "off" (or "v1" for a version). "<tactic>.version" (the Designer's convention): enum ["v1", "v2", ...],
// default "v1" = today's code. A batch that leaves a piece's option out gets its default (src/agent/fight/settings.js),
// so batches that do not mention a piece fight exactly as before. Option files are not locked: adding one never
// changes harness_hash. A broken file is left out here (its paths are then "not a setting"); lab.js reports it.
export const OPTIONS_DIR = path.join(here, 'options');
const SCHEMA_FILE = path.join(here, 'batch.schema.json');
const coreSchema = () => JSON.parse(readFileSync(SCHEMA_FILE, 'utf8'));
const PATH_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,4}$/;
const coreLeaf = (schema, p) => { let s = schema.properties.settings; for (const k of p) { if (!s?.properties?.[k]) return { leaf: false, node: s, missing: true }; s = s.properties[k]; } return { leaf: !(s.type === 'object' && s.properties), node: s }; };
function checkValue(v, s) { // one option value against its schema: null or the error
    if (s.enum) return s.enum.includes(v) ? null : `${JSON.stringify(v)} not one of ${s.enum.join(', ')}`;
    if (s.type === 'boolean') return typeof v === 'boolean' ? null : 'not a boolean';
    if (s.type === 'integer' || s.type === 'number') {
        if (typeof v !== 'number' || !Number.isFinite(v) || (s.type === 'integer' && !Number.isInteger(v))) return `not ${s.type === 'integer' ? 'an integer' : 'a number'}`;
        if (s.minimum !== undefined && v < s.minimum) return `${v} < ${s.minimum}`;
        if (s.maximum !== undefined && v > s.maximum) return `${v} > ${s.maximum}`;
        return null;
    }
    return 'schema has no type';
}
/** Checks one option file (parsed) against the convention; `taken`: paths already claimed (path -> origin). Returns errors. */
export function validateOptionFile(doc, file = null, taken = new Map(), schema = coreSchema()) {
    const errs = [], at = file ? path.basename(file) : 'options';
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return [`${at}: not an object`];
    if (typeof doc.piece !== 'string' || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(doc.piece)) errs.push(`${at}: piece must match ^[a-z0-9][a-z0-9-]{0,40}$`);
    else if (file && path.basename(file) !== `${doc.piece}.json`) errs.push(`${at}: file must be named ${doc.piece}.json`);
    if (!['tactician', 'designer'].includes(doc.by)) errs.push(`${at}: by must be tactician or designer`);
    if (typeof doc.why !== 'string' || !doc.why.trim()) errs.push(`${at}: why is required`);
    if (!Array.isArray(doc.options) || !doc.options.length) { errs.push(`${at}: options must be a non-empty list`); return errs; }
    for (const [i, o] of doc.options.entries()) {
        const w = `${at}: options[${i}]${o?.path ? ` (${o.path})` : ''}`;
        if (!o || typeof o !== 'object') { errs.push(`${w}: not an object`); continue; }
        if (typeof o.path !== 'string' || !PATH_RE.test(o.path)) { errs.push(`${w}: path must be dotted lower_case words, 2-5 deep`); continue; }
        const p = o.path.split('.'), s = o.schema;
        if (!s || typeof s !== 'object') { errs.push(`${w}: schema is required`); continue; }
        const keys = Object.keys(s).filter(k => !['type', 'minimum', 'maximum', 'enum', 'description'].includes(k));
        if (keys.length) errs.push(`${w}: schema may only use type, minimum, maximum, enum (not ${keys.join(', ')})`);
        if (s.enum) {
            if (!Array.isArray(s.enum) || s.enum.length < 2 || new Set(s.enum).size !== s.enum.length || !s.enum.every(x => typeof x === 'string' || typeof x === 'number')) errs.push(`${w}: enum must list 2+ distinct strings / numbers`);
        } else if (s.type === 'integer' || s.type === 'number') {
            if (!Number.isFinite(s.minimum) || !Number.isFinite(s.maximum) || s.minimum >= s.maximum) errs.push(`${w}: a number needs minimum < maximum`);
        } else if (s.type !== 'boolean') errs.push(`${w}: schema must be boolean, integer, number (with minimum, maximum) or an enum`);
        const bad = checkValue(o.default, s);
        if (bad) errs.push(`${w}: default ${bad}`);
        if (typeof o.description !== 'string' || !o.description.trim() || /\n/.test(o.description) || o.description.length > 200) errs.push(`${w}: description: one line, 1-200 characters`);
        if (p.at(-1) === 'version') {
            if (!s.enum || s.enum[0] !== 'v1' || !s.enum.every(x => /^v\d+$/.test(x))) errs.push(`${w}: a version is an enum ["v1", "v2", ...] starting with v1`);
            if (o.default !== 'v1') errs.push(`${w}: a version defaults to "v1" (today's code)`);
        } else if (s.type === 'boolean' && o.default !== false) errs.push(`${w}: a switch defaults to false (off)`);
        else if (s.enum && o.default !== 'off') errs.push(`${w}: a choice defaults to "off" (and lists it)`);
        const c = coreLeaf(schema, p);
        if (!c.missing) errs.push(`${w}: ${o.path} is a core setting (batch.schema.json)`);
        for (let k = 1; k < p.length; k++) { const pre = coreLeaf(schema, p.slice(0, k)); if (!pre.missing && pre.leaf) errs.push(`${w}: ${p.slice(0, k).join('.')} is a core value, not a group`); }
        for (const [q, by] of taken) {
            if (q === o.path) errs.push(`${w}: ${o.path} is already an option of ${by}`);
            else if (q.startsWith(o.path + '.') || o.path.startsWith(q + '.')) errs.push(`${w}: ${o.path} overlaps ${q} (${by})`);
        }
        if (!errs.some(e => e.startsWith(w))) taken.set(o.path, doc.piece);
    }
    return errs;
}
/** Every option file: {pieces: [{piece, by, why, file, options}], options: [{path, schema, default, description, origin}], errors: [...]}. */
export function loadOptions(dir = OPTIONS_DIR) {
    const out = { pieces: [], options: [], errors: [] };
    if (!existsSync(dir)) return out;
    const schema = coreSchema(), taken = new Map();
    for (const n of readdirSync(dir).filter(n => n.endsWith('.json')).sort()) {
        const f = path.join(dir, n);
        let doc; try { doc = JSON.parse(readFileSync(f, 'utf8')); } catch (e) { out.errors.push(`${n}: ${e.message}`); continue; }
        const trial = new Map(taken), errs = validateOptionFile(doc, f, trial, schema);
        if (errs.length) { out.errors.push(...errs); continue; } // a broken file is left out whole
        for (const [k, v] of trial) taken.set(k, v);
        out.pieces.push({ piece: doc.piece, by: doc.by, why: doc.why, file: f, example: !!doc.example, options: doc.options.map(o => o.path) });
        for (const o of doc.options) out.options.push({ path: o.path, schema: o.schema, default: o.default, description: o.description, origin: doc.piece, by: doc.by });
    }
    return out;
}
/** batch.schema.json with every valid option file's paths added under settings (new groups closed, additionalProperties false). */
export function fullSchema(opts = loadOptions()) {
    const schema = coreSchema();
    for (const o of opts.options) {
        let s = schema.properties.settings; const p = o.path.split('.');
        for (const k of p.slice(0, -1)) { s.properties[k] ??= { type: 'object', additionalProperties: false, properties: {} }; s = s.properties[k]; }
        s.properties[p.at(-1)] = o.schema;
    }
    return schema;
}
/** Every knob the loop may move: core (batch.schema.json, origin "core", default the reference batch's value) then each
 * option file's, in loop.js's KNOBS shape {path: [...], type, min, max, enum} plus default, description, origin.
 * Pieces marked "example": true (the plumbing's proof) are left out unless {examples: true}. */
export function allOptions({ examples = false } = {}) {
    const out = [];
    let ref = {}; try { ref = JSON.parse(readFileSync(path.join(here, 'batches', 'reference.json'), 'utf8')).settings; } catch {}
    (function walk(s, at) {
        if (s.type === 'object' && s.properties) { for (const [k, v] of Object.entries(s.properties)) walk(v, [...at, k]); return; }
        out.push({ path: at, type: s.enum ? 'enum' : s.type, min: s.minimum, max: s.maximum, enum: s.enum, default: at.reduce((x, k) => x?.[k], ref), description: s.description ?? null, origin: 'core' });
    })(coreSchema().properties.settings, []);
    const opts = loadOptions();
    const skip = new Set(opts.pieces.filter(p => p.example && !examples).map(p => p.piece));
    for (const o of opts.options) if (!skip.has(o.origin)) out.push({ path: o.path.split('.'), type: o.schema.enum ? 'enum' : o.schema.type, min: o.schema.minimum, max: o.schema.maximum, enum: o.schema.enum, default: o.default, description: o.description, origin: o.origin });
    return out;
}
/** A copy of settings with every option file's default filled in where the settings leave it out (core keys untouched). */
export function withOptionDefaults(settings, opts = loadOptions()) {
    const s = JSON.parse(JSON.stringify(settings ?? {}));
    for (const o of opts.options) { const p = o.path.split('.'); let x = s; for (const k of p.slice(0, -1)) x = x[k] ??= {}; if (!(p.at(-1) in x)) x[p.at(-1)] = o.default; }
    return s;
}

/** Checks a batch file against batch.schema.json plus the option files' paths (the subset of JSON Schema it uses).
 * Option paths a batch leaves out are fine (they take their defaults). Returns a list of errors. */
export function validateBatch(doc) {
    const schema = fullSchema();
    const errs = [];
    const check = (v, s, at) => {
        if (s.enum && !s.enum.includes(v)) return errs.push(`${at}: ${JSON.stringify(v)} not one of ${s.enum.join(', ')}`);
        if (s.type === 'object') {
            if (typeof v !== 'object' || v === null || Array.isArray(v)) return errs.push(`${at}: not an object`);
            for (const r of s.required ?? []) if (!(r in v)) errs.push(`${at}.${r}: required`);
            for (const [k, x] of Object.entries(v)) {
                if (s.properties?.[k]) check(x, s.properties[k], `${at}.${k}`);
                else if (s.additionalProperties === false && !k.startsWith('_')) errs.push(`${at}.${k}: not a setting`);
            }
        } else if (s.type === 'number' || s.type === 'integer') {
            if (typeof v !== 'number' || (s.type === 'integer' && !Number.isInteger(v))) return errs.push(`${at}: not ${s.type === 'integer' ? 'an integer' : 'a number'}`);
            if (s.minimum !== undefined && v < s.minimum) errs.push(`${at}: ${v} < ${s.minimum}`);
            if (s.maximum !== undefined && v > s.maximum) errs.push(`${at}: ${v} > ${s.maximum}`);
        } else if (s.type === 'boolean' && typeof v !== 'boolean') errs.push(`${at}: not a boolean`);
        else if (s.type === 'string') { if (typeof v !== 'string') errs.push(`${at}: not a string`); else if (s.pattern && !new RegExp(s.pattern).test(v)) errs.push(`${at}: does not match ${s.pattern}`); }
    };
    check(doc, schema, 'batch');
    return errs;
}

/** Reads all trial lines of a batch (results/<batch>/trials.jsonl). */
export function readTrials(batch, file = 'trials.jsonl') {
    const f = path.join(here, 'results', batch, file);
    return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
}

/** The screen stage: the N hardest trials by the reference batch's mean score; before the reference has scores for
 * the whole suite, the trials it has none for are filled in by a fixed stratified pick (every enemy kind, then
 * gear / companion / terrain spread round-robin), so the reference's own screen is that stratified set. */
export function screenTrials(all, refScores = new Map(), n = SUITE.screen_size) {
    const scored = all.filter(t => refScores.has(t.trial_id)).sort((a, b) => refScores.get(a.trial_id) - refScores.get(b.trial_id));
    const out = scored.slice(0, n);
    if (out.length < n) {
        const by = new Map();
        for (const t of all) if (!out.includes(t)) { const k = t.scenario; by.set(k, [...(by.get(k) ?? []), t]); }
        // a fixed spread inside each enemy kind: step through its list by a stride co-prime to the dimension sizes
        const lists = [...by.values()].map(l => l.map((_, i) => l[(i * 37) % l.length]));
        for (let i = 0; out.length < n; i++) { let any = false; for (const l of lists) if (i < l.length && out.length < n) { out.push(l[i]); any = true; } if (!any) break; }
    }
    return out;
}

/** (groups, Talon 2026-12-22) A group's screen, spread over its enemy kinds: an even share of the N per enemy kind
 * (floor(N / kinds); the leftover slots, and any share a kind is too small to fill, go one each to the kinds with the
 * most trials, ties in suite order); inside each kind its hardest trials by the reference (screenTrials over that
 * kind alone, so a kind the reference has not fully scored gets the same stratified fill). The list interleaves the
 * kinds round-robin (hardest of each first), so any prefix is spread too. */
export function spreadScreenTrials(all, refScores = new Map(), n = SUITE.screen_size) {
    const by = new Map();
    for (const t of all) by.set(t.scenario, [...(by.get(t.scenario) ?? []), t]);
    const kinds = [...by.keys()], quota = new Map();
    const order = [...kinds].sort((a, b) => by.get(b).length - by.get(a).length); // the most trials first (stable: suite order)
    let left = Math.min(n, all.length);
    for (const k of kinds) { const q = Math.min(Math.floor(n / kinds.length), by.get(k).length); quota.set(k, q); left -= q; }
    while (left > 0) { let any = false; for (const k of order) if (left > 0 && quota.get(k) < by.get(k).length) { quota.set(k, quota.get(k) + 1); left--; any = true; } if (!any) break; }
    const lists = kinds.map(k => screenTrials(by.get(k), refScores, quota.get(k)));
    const out = [];
    for (let i = 0; lists.some(l => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]);
    return out;
}
