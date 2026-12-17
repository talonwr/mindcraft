// Shared by the travel courses (run_*, gear_dash): open country at night, as RED meets it on a walk. Not a course.
import { seeded } from '../../../lib/cell.js';
import { rough } from '../../../lib/parts.js';

/** Grass over stone with the agent standing at y = top + 1: scattered oaks, bumps and tall grass. keep: [x, z] spots left clear. */
export function field(b, seed, [sx, , sz], top = 2, keep = []) {
    const rng = seeded(seed);
    b.fill(0, 0, 0, sx - 1, top - 1, sz - 1, 'stone');
    b.fill(0, top, 0, sx - 1, top, sz - 1, 'grass_block');
    rough(b, rng, [6, 1, sx - 7, sz - 2], top + 1, Math.floor(sx * sz / 90), 'grass_block', keep);
    for (let i = 0; i < Math.floor(sx * sz / 110); i++) {
        const x = rng.int(6, sx - 7), z = rng.int(2, sz - 3);
        if (keep.some(([kx, kz]) => Math.abs(kx - x) <= 3 && Math.abs(kz - z) <= 3)) continue;
        b.fill(x, top + 1, z, x, top + 4, z, 'oak_log');
        b.fill(x - 1, top + 4, z - 1, x + 1, top + 5, z + 1, 'oak_leaves[persistent=true]', 'replace air');
    }
    for (let i = 0; i < Math.floor(sx * sz / 40); i++)
{ const x = rng.int(1, sx - 2), z = rng.int(1, sz - 2); b.fill(x, top + 1, z, x, top + 1, z, 'short_grass', 'replace air'); }
}

/** An enemy the runner counts, with nothing in its hands: mob() in parts.js gives every drowned a trident. */
export function plain(b, type, x, y, z, follow = 0) {
    const parts = ['Tags:["ch_target"]', 'PersistenceRequired:1b', 'NoAI:1b'];
    if (follow) parts.push(`attributes:[{id:"minecraft:follow_range",base:${follow}.0}]`);
    b.summon(type, x, y, z, `{${parts.join(',')}}`);
}

/** A thing lying on the ground that does not despawn during a run. */
export function drop(b, item, count, x, y, z) {
    b.summon('item', x, y, z, `{Item:{id:"minecraft:${item}",count:${count}},Age:-32768s,PickupDelay:0s,Tags:["ch_keep"]}`);
}
