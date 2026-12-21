#!/usr/bin/env node
// Sums up arena runs as markdown. As a command, compares result folders:
//   node tests/arena/summary.js tests/arena/results/baseline                 the summary of one
//   node tests/arena/summary.js tests/arena/results/baseline tests/arena/results/try1   before and after

import { readFileSync, existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { TIER_ORDER, SCENARIOS } from './scenarios.js';

const avg = (xs) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
const f1 = (v) => v === null || v === undefined ? '-' : (Math.round(v * 10) / 10).toString();

export function groups(results) {
    const map = new Map();
    for (const r of results) {
        const key = `${r.scenario}|${r.tier}`;
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(r);
    }
    return map;
}

export function cell(runs) {
    const survived = runs.filter(r => r.survived).length;
    return {
        n: runs.length, survived, rate: survived / runs.length,
        health: avg(runs.map(r => r.health_left)),
        clear: avg(runs.filter(r => r.time_to_clear !== null).map(r => r.time_to_clear)),
        cleared: runs.filter(r => r.outcome === 'cleared').length,
        kills: avg(runs.map(r => r.kills)), mobs: runs[0].mobs,
        damage: avg(runs.map(r => r.damage_taken)),
        golem_hits: runs.some(r => r.golem_hits !== null) ? runs.reduce((a, r) => a + (r.golem_hits ?? 0), 0) : null,
        causes: runs.filter(r => r.death_cause).map(r => r.death_cause.replace(/^RED /, '')),
    };
}

export function summarize(results, title = 'Arena results') {
    const by = groups(results);
    const scenarios = [...new Set(results.map(r => r.scenario))];
    const tiers = TIER_ORDER.filter(t => results.some(r => r.tier === t));
    const lines = [`# ${title}`, '', `${results.length} runs. Cell: survived/runs, average health left (dead = 0).`, ''];
    lines.push(`| scenario | ${tiers.join(' | ')} |`, `| --- | ${tiers.map(() => '---').join(' | ')} |`);
    for (const s of scenarios) {
        lines.push(`| ${s} | ${tiers.map(t => {
            const runs = by.get(`${s}|${t}`);
            if (!runs) return '';
            const c = cell(runs);
            return `${c.survived}/${c.n} · ${f1(c.health)}hp`;
        }).join(' | ')} |`);
    }
    lines.push('', '## Detail', '', '| scenario | tier | survived | health left | cleared | time to clear (s) | kills | damage taken | golem hits | deaths |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const s of scenarios) for (const t of tiers) {
        const runs = by.get(`${s}|${t}`);
        if (!runs) continue;
        const c = cell(runs);
        lines.push(`| ${s} | ${t} | ${c.survived}/${c.n} | ${f1(c.health)} | ${c.cleared}/${c.n} | ${f1(c.clear)} | ${f1(c.kills)}/${c.mobs} | ${f1(c.damage)} | ${c.golem_hits ?? '-'} | ${c.causes.join('; ') || '-'} |`);
    }
    const total = cell(results.length ? results : [{ survived: 0, mobs: 0 }]);
    lines.push('', `All runs: survived ${total.survived}/${results.length}, average health left ${f1(total.health)}.`, '');
    lines.push('Scenarios:', ...scenarios.map(s => `- ${s}: ${SCENARIOS[s]?.title ?? ''}`), '');
    return lines.join('\n');
}

/** Before and after, cell by cell: survival and health, with the change. */
export function compare(before, after, names = ['before', 'after']) {
    const a = groups(before), b = groups(after);
    const lines = [`| scenario | tier | ${names[0]} survived | ${names[1]} survived | ${names[0]} health | ${names[1]} health | ${names[0]} dmg | ${names[1]} dmg |`, '| --- | --- | --- | --- | --- | --- | --- | --- |'];
    let sa = 0, sb = 0, na = 0, nb = 0, ha = [], hb = [];
    for (const key of [...new Set([...a.keys(), ...b.keys()])]) {
        const [s, t] = key.split('|');
        const ca = a.get(key) ? cell(a.get(key)) : null, cb = b.get(key) ? cell(b.get(key)) : null;
        if (ca && cb) { sa += ca.survived; na += ca.n; sb += cb.survived; nb += cb.n; ha.push(ca.health); hb.push(cb.health); }
        lines.push(`| ${s} | ${t} | ${ca ? `${ca.survived}/${ca.n}` : '-'} | ${cb ? `${cb.survived}/${cb.n}` : '-'} | ${f1(ca?.health)} | ${f1(cb?.health)} | ${f1(ca?.damage)} | ${f1(cb?.damage)} |`);
    }
    lines.push('', `Cells in both: survived ${sa}/${na} -> ${sb}/${nb}, average health ${f1(avg(ha))} -> ${f1(avg(hb))}.`);
    return lines.join('\n');
}

const load = (dir) => {
    const file = path.join(dir, 'runs.jsonl');
    if (!existsSync(file)) throw new Error(`no runs.jsonl in ${dir}`);
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
};

// ---- bulk runs: confidence intervals, and before/after between two commits or labels ---------------------------

/** Wilson 95% interval of a rate. */
export function wilson(k, n) {
    if (!n) return [0, 1];
    const z = 1.96, p = k / n, d = 1 + z * z / n;
    const c = (p + z * z / (2 * n)) / d, h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
    return [Math.max(0, c - h), Math.min(1, c + h)];
}
/** Mean and the half-width of its 95% interval. */
export function meanCI(xs) {
    const n = xs.length; if (!n) return [null, null];
    const m = avg(xs), sd = n > 1 ? Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (n - 1)) : 0;
    return [m, 1.96 * sd / Math.sqrt(n)];
}
const valid = (results) => results.filter(r => r.outcome !== 'invalid' && r.outcome !== 'agent_left');
const keyOf = (r) => `${r.scenario}|${r.env ?? 'open'}|${r.tier}`;
const pct = (v) => `${Math.round(v * 100)}%`;
export function cellCI(runs) {
    const k = runs.filter(r => r.survived).length, n = runs.length;
    const [lo, hi] = wilson(k, n), [h, hh] = meanCI(runs.map(r => r.health_left));
    return { k, n, rate: k / n, lo, hi, h, hh, dmg: avg(runs.map(r => r.damage_taken)), kills: avg(runs.map(r => r.kills)), mobs: runs[0]?.mobs,
        causes: runs.filter(r => r.death_cause).map(r => r.death_cause.replace(/^RED\d* /, '')) };
}
const byKey = (results) => { const m = new Map(); for (const r of valid(results)) { const k = keyOf(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); } return m; };

export function summarizeCI(results, title = 'Arena results') {
    const m = byKey(results);
    const lines = [`# ${title}`, '', `${results.length} runs (${results.length - valid(results).length} invalid left out). Survival with its Wilson 95% interval; health left (dead = 0) mean ± 95%.`, '',
        '| scenario | env | tier | n | survived | 95% CI | health | dmg taken | kills | causes of death |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |'];
    const order = (k) => { const [s, e, t] = k.split('|'); return [s, e, TIER_ORDER.indexOf(t)]; };
    for (const key of [...m.keys()].sort((a, b) => { const x = order(a), y = order(b); return x[0].localeCompare(y[0]) || x[1].localeCompare(y[1]) || x[2] - y[2]; })) {
        const [s, e, t] = key.split('|'), c = cellCI(m.get(key));
        const causes = [...new Set(c.causes.map(x => x.replace(/ by .*/, ' by ' + (x.match(/ by (\w+)/)?.[1] ?? ''))))].join('; ');
        lines.push(`| ${s} | ${e} | ${t} | ${c.n} | ${c.k}/${c.n} ${pct(c.rate)} | ${pct(c.lo)}-${pct(c.hi)} | ${f1(c.h)} ± ${f1(c.hh)} | ${f1(c.dmg)} | ${f1(c.kills)}/${c.mobs} | ${causes || '-'} |`);
    }
    return lines.join('\n');
}

/** Before and after between two values of a field (commit or label), cell by cell, with the difference in survival. */
export function diffCI(results, field, a, b) {
    const A = byKey(results.filter(r => String(r[field]) === a)), B = byKey(results.filter(r => String(r[field]) === b));
    const lines = [`| scenario | env | tier | ${a} survived | ${b} survived | change | ${a} health | ${b} health |`, '| --- | --- | --- | --- | --- | --- | --- | --- |'];
    for (const key of [...new Set([...A.keys(), ...B.keys()])].sort()) {
        const [s, e, t] = key.split('|');
        const ca = A.get(key) ? cellCI(A.get(key)) : null, cb = B.get(key) ? cellCI(B.get(key)) : null;
        let change = '-';
        if (ca && cb) {
            // difference of two rates, normal approximation: "clear" when the interval leaves 0 out
            const d = cb.rate - ca.rate, se = Math.sqrt(ca.rate * (1 - ca.rate) / ca.n + cb.rate * (1 - cb.rate) / cb.n);
            change = `${d >= 0 ? '+' : ''}${pct(d)}${se > 0 && Math.abs(d) > 1.96 * se ? ' (clear)' : ''}`;
        }
        lines.push(`| ${s} | ${e} | ${t} | ${ca ? `${ca.k}/${ca.n} ${pct(ca.rate)}` : '-'} | ${cb ? `${cb.k}/${cb.n} ${pct(cb.rate)}` : '-'} | ${change} | ${ca ? `${f1(ca.h)} ± ${f1(ca.hh)}` : '-'} | ${cb ? `${f1(cb.h)} ± ${f1(cb.hh)}` : '-'} |`);
    }
    return lines.join('\n');
}

const loadJsonl = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
    const args = process.argv.slice(2);
    if (args[0] === '--jsonl') {
        //   summary.js --jsonl f.jsonl                           cells with confidence intervals
        //   summary.js --jsonl f.jsonl --by commit A B           before (A) and after (B); --by label as well
        const results = args[1].split(',').flatMap(loadJsonl);
        if (args[2] === '--by') console.log(diffCI(results, args[3], args[4], args[5]));
        else console.log(summarizeCI(results, `Arena results: ${path.basename(args[1])}`));
    } else {
        const dirs = args;
        if (dirs.length === 1) console.log(summarize(load(dirs[0]), `Arena results: ${path.basename(dirs[0])}`));
        else if (dirs.length === 2) console.log(compare(load(dirs[0]), load(dirs[1]), dirs.map(d => path.basename(d))));
        else console.log('usage: summary.js <results dir> [<results dir to compare>] | --jsonl <file[,file]> [--by commit|label <a> <b>]');
    }
}
