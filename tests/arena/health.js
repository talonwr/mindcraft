// The production health check of a worker that is also a production machine (the Mac Studio; Talon 2026-12-30: the lab
// must not slow down his services). workers.json: "health": { "steps": [40, 28, 19], ... } on that worker.
// loop.js starts this file there over SSH as its own process (launchd would throttle a child of the loop). Every ~17 s it
// reads free CPU, free memory, Postgres and the services' answer times, and writes the verdict to --out:
//   closed after BAD slow reads in a row; open again after GOOD good reads with CPU to spare (or, after 20 minutes,
//   just good ones). loop.js then stops the fights, voids those since ok_at, and starts again with fewer arenas.
// At a close it stops the fights itself (guard-trip.json, then worker-clean.sh), so a loop stuck in a slow SSH call does not
// delay that; the loop's guard branch does the bookkeeping. When its stdin closes (the loop is gone) it stops what still runs
// and ends. A file <out>.force makes every read slow (for testing a trip). Not a locked file.
import { execFile } from 'child_process';
import { readFileSync, writeFileSync, renameSync, appendFileSync, statSync, existsSync } from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

export const BAD = 4, GOOD = 4, IDLE_TO_OPEN = 30, RELAX_MS = 20 * 60000, STALE_MS = 180000;
export const slow = (p) => !Number.isFinite(p.idle) || !Number.isFinite(p.free) || p.took > 25000 || p.idle < 8 || p.svc > 1500 || p.pg > 2500 || p.free < 25;
export const whyOf = (p) => `CPU idle ${p.idle}%, services ${p.svc} ms, database ${p.pg} ms, memory free ${p.free}%, check took ${Math.round(p.took / 1000)} s`;

/** The verdict after one more read. h: { closed, bad, good, ok_at, closed_at, why } */
export function advance(h, p) {
    const t = Date.parse(p.at), s = slow(p), n = { ...h, at: p.at, probe: p };
    if (!h.closed) {
        n.bad = s ? (h.bad ?? 0) + 1 : 0;
        if (!s) n.ok_at = p.at;
        if (n.bad >= BAD) { n.closed = true; n.closed_at = p.at; n.good = 0; n.why = `Studio slow: ${whyOf(p)}`; }
    } else {
        n.good = !s && (p.idle >= IDLE_TO_OPEN || t - Date.parse(h.closed_at) > RELAX_MS) ? (h.good ?? 0) + 1 : 0;
        if (n.good >= GOOD) { n.closed = false; n.bad = 0; n.ok_at = p.at; n.why = null; }
    }
    return n;
}

/** What loop.js makes of the file: { open, why, ok_at, trip, bad }. A missing or old file is closed but stale: nobody is
 *  watching, which is no sign of a slow Studio (no step down, and the loop's stall timer runs on). Open needs a good read first. */
export function verdict(h, now = Date.now()) {
    if (!h?.at || now - Date.parse(h.at) > STALE_MS) return { open: false, why: `no health check ${h?.at ? `since ${h.at}` : 'yet'}`, stale: true };
    if (!h.closed && !h.ok_at) return { open: false, why: 'no good health read yet' };
    return h.closed ? { open: false, why: h.why, ok_at: h.ok_at, trip: h.closed_at } : { open: true, ok_at: h.ok_at, bad: h.bad ?? 0 };
}

/** Arenas now: down one step at each trip while fights ran, up one after 6 h without. st: { step, at } */
export const STEP_UP_MS = 6 * 3600000, HOLD_MS = 2 * 3600000;
/** One more trip: a step down; at the lowest step already, or the third within an hour, a rest of 2 h too. */
export function trip(st, steps, now = Date.now()) {
    const last = (steps?.length ?? 1) - 1, trips = [...(st.trips ?? []), now].filter(t => now - t < 3600000);
    return { step: Math.min(last, st.step + 1), at: now, trips, hold_until: st.step >= last || trips.length >= 3 ? now + HOLD_MS : null };
}
export const arenasAt = (steps, step, max) => Math.min(max, steps?.[Math.min(step ?? 0, steps.length - 1)] ?? max);

async function main() {
    const arg = (k) => { const i = process.argv.indexOf(k); return i < 0 ? undefined : process.argv[i + 1]; };
    const out = arg('--out'), logf = arg('--log'), every = Number(arg('--every') ?? 17) * 1000;
    const run = (c, a, t) => new Promise(r => { const t0 = performance.now(); execFile(c, a, { timeout: t, maxBuffer: 1e8 }, (e, o) => r({ ms: Math.round(performance.now() - t0), ok: !e, out: String(o || '') })); });
    const http = async (p) => { const t0 = performance.now(); try { const r = await fetch(`http://127.0.0.1:${p}/`, { signal: AbortSignal.timeout(10000) }); await r.arrayBuffer(); return Math.round(performance.now() - t0); } catch { return 10000; } };
    const home = process.env.ARENA_HOME, clean = arg('--clean') && path.resolve(arg('--clean'));
    const fighting = () => { try { process.kill(Number(readFileSync(path.join(home, 'loop-bulk.pid'), 'utf8')), 0); return true; } catch { return false; } };
    let stopping = null;
    const stop = (reason, extra = {}) => stopping ??= (async () => {
        if (!home || !clean || !fighting()) return;
        writeFileSync(path.join(home, 'guard-trip.json'), JSON.stringify({ at: new Date().toISOString(), reason, ...extra }) + '\n');
        await run(clean, [], 120000);
    })().catch((e) => console.error(`health.js: stop failed: ${e.message}`)).finally(() => { stopping = null; });
    let ending = false; const end = async () => { if (ending) return; ending = true; await stopping; await stop('the loop is gone'); process.exit(0); };
    process.stdin.resume(); process.stdin.on('end', end); process.stdin.on('error', end); process.on('SIGHUP', end); process.on('SIGTERM', end);
    let h = {}; try { const o = JSON.parse(readFileSync(out, 'utf8')); if (Date.now() - Date.parse(o.at) < 10 * 60000) h = o; } catch {}
    for (;;) {
        const t0 = performance.now();
        const [top, pg, mem, ...svc] = await Promise.all([run('/usr/bin/top', ['-l', '2', '-n', '0', '-s', '3'], 30000),
            run('/opt/homebrew/bin/psql', ['-h', '127.0.0.1', '-p', '5433', '-d', 'postgres', '-Atc', 'select 1'], 15000), run('/usr/bin/memory_pressure', [], 15000), ...[5500, 5670, 5690, 5480, 5600].map(http)]);
        const p = { at: new Date().toISOString(), idle: Number((/([\d.]+)% idle/.exec(top.out.split('CPU usage').at(-1)) || [])[1]), load: Number((/Load Avg: ([\d.]+)/.exec(top.out) || [])[1]),
            pg: pg.ok ? pg.ms : 15000, free: Number((/percentage: (\d+)/.exec(mem.out) || [])[1]), svc: svc.sort((a, b) => a - b)[2] };
        p.took = Math.round(performance.now() - t0);
        if (existsSync(out + '.force')) { p.forced = true; p.idle = 0; }
        h = advance(h, p);
        writeFileSync(out + '.tmp', JSON.stringify(h)); renameSync(out + '.tmp', out);
        if (h.closed) await stop(h.why, { health: true, ok_at: h.ok_at }); // (again at every closed read: a chunk that slipped in, a clean that failed)
        if (logf) { try { if (statSync(logf).size > 20e6) renameSync(logf, logf + '.1'); } catch {} appendFileSync(logf, JSON.stringify({ ...p, closed: !!h.closed }) + '\n'); }
        await new Promise(r => setTimeout(r, every));
    }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
