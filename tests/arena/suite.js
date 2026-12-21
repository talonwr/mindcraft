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
    'suite.js', 'suite.json', 'score.js', 'batch.schema.json', 'server.sh', 'timescale.mjs', 'red_modes.json'];
export const harnessHash = () => sha(LOCKED.map(f => path.join(here, f)));
export const LOCK_FILE = path.join(here, 'harness.lock');
export const expectedHarnessHash = () => existsSync(LOCK_FILE) ? readFileSync(LOCK_FILE, 'utf8').trim() : null;

/** The fight code a batch may change (src/agent/fight/** and the modules it still points into) and the resolved settings. */
export function codeHash(settings) {
    const files = [...walk(path.join(repo, 'src/agent/fight')), ...['library/skills.js', 'combat.js', 'modes.js', 'reflexes.js'].map(f => path.join(repo, 'src/agent', f))];
    const h = createHash('sha256').update(sha(files)).update(JSON.stringify(settings));
    return h.digest('hex').slice(0, 16);
}

/** Checks a batch file against batch.schema.json (the subset of JSON Schema it uses). Returns a list of errors. */
export function validateBatch(doc) {
    const schema = JSON.parse(readFileSync(path.join(here, 'batch.schema.json'), 'utf8'));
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
