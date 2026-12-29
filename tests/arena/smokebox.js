// (2026-12-29) Where smokes (lab.js smoke) and replays (replay.js) run: the primary worker of workers.json, in its own
// checkout beside the loop's ("smoke": {home, dir, slots, arenas, time_scale, heap, env} in that worker's entry). Read
// at each call. mbp-boss had this until it was retired; now fighen-vm (~/arena-smoke, README: Smoke checkout).
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
/** {name, ssh, home, dir, slots, arenas, time_scale, heap, node, replay, exports} or {error}. */
export function smokeBox() {
    let W; try { W = JSON.parse(readFileSync(path.join(here, 'workers.json'), 'utf8')).workers; } catch (e) { return { error: `workers.json: ${e.message}` }; }
    const p = W.find(w => w.primary && !w.disabled);
    if (!p) return { error: 'no primary worker in workers.json: smokes, replays and fulls wait for Red' };
    if (!p.smoke) return { error: `${p.name} (the primary) has no smoke checkout ("smoke" in workers.json)` };
    const s = p.smoke, q = (v) => `"${String(v).replace(/^~\//, '$HOME/')}"`;
    const env = { ARENA_HOME: `~/${s.home}`, ARENA_HEAP: s.heap ?? '2G', ...(p.env?.ARENA_JAVA ? { ARENA_JAVA: p.env.ARENA_JAVA } : {}), ...(p.env?.ARENA_NODE ? { ARENA_NODE: p.env.ARENA_NODE } : {}), ...(s.env ?? {}) };
    return { name: p.name, ssh: p.ssh, home: s.home, dir: s.dir, slots: s.slots ?? [20, 21], arenas: s.arenas ?? 2, time_scale: s.time_scale ?? p.time_scale ?? 5, heap: env.ARENA_HEAP,
        node: p.node ?? '/opt/homebrew/opt/node@22/bin/node', replay: s.replay ?? true,
        exports: `export PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin; ${Object.entries(env).map(([k, v]) => `export ${k}=${q(v)};`).join(' ')}` };
}
