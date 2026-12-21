// The terrains a fight is run in. Each is built with RCON /fill on the arena's floor before every fight (so a
// creeper crater or RED's own pillar never carries over), from a seeded generator: the same environment and seed
// give the same trees, hills and water every run and every version of the code.
//
// build(run, ctx) lays it out. ctx: { cx, cz, Y, H, random }. It returns a terrain:
//   free(dx, dz)   true when a mob can be summoned standing at that column (not in a trunk, wall or water)
//   ground(dx, dz) how many blocks above the arena floor the standing level there is (hills)
//   place(dx, dz)  optional: where a scenario's spot goes in this terrain (the corridor folds the ring into it)
// kit_extra: added to every tier's kit. wall: the arena wall's height.

const sq = (x) => x * x;
const open = { free: () => true, ground: () => 0 };

export const ENVIRONMENTS = {
    open: { title: 'open field', build: async () => open },

    forest: {
        title: 'forest (oak trees: cover, and in the way)',
        build: async (run, { cx, cz, Y, H, random }) => {
            await run(`fill ${cx - H} ${Y - 1} ${cz - H} ${cx + H} ${Y - 1} ${cz + H} grass_block`);
            const trunks = [];
            for (let tries = 0; trunks.length < 16 && tries < 200; tries++) {
                const x = Math.round((random() * 2 - 1) * (H - 3)), z = Math.round((random() * 2 - 1) * (H - 3));
                if (Math.hypot(x, z) < 4 || trunks.some(t => Math.hypot(t[0] - x, t[1] - z) < 5)) continue;
                trunks.push([x, z]);
            }
            for (const [x, z] of trunks) {
                const X = cx + x, Z = cz + z;
                await run(`fill ${X - 2} ${Y + 3} ${Z - 2} ${X + 2} ${Y + 4} ${Z + 2} oak_leaves[persistent=true] keep`);
                await run(`fill ${X - 1} ${Y + 5} ${Z - 1} ${X + 1} ${Y + 6} ${Z + 1} oak_leaves[persistent=true] keep`);
                await run(`fill ${X} ${Y} ${Z} ${X} ${Y + 5} ${Z} oak_log replace`);
            }
            return { free: (dx, dz) => !trunks.some(([x, z]) => Math.abs(x - dx) <= 1 && Math.abs(z - dz) <= 1), ground: () => 0 };
        },
    },

    water: {
        title: 'lake edge (water from 7 blocks east, 3 deep)',
        build: async (run, { cx, cz, Y, H }) => {
            await run(`fill ${cx + 7} ${Y - 3} ${cz - H} ${cx + H} ${Y - 1} ${cz + H} water`);
            await run(`fill ${cx + 7} ${Y - 1} ${cz - H} ${cx + 7} ${Y - 1} ${cz + H} sand`); // a beach edge
            return { free: (dx) => dx < 6, ground: () => 0, place: (dx, dz) => (dx >= 6 ? [Math.min(5, 12 - dx), dz] : [dx, dz]) };
        },
    },

    hills: {
        title: 'uneven hills (mounds 2-3 high)',
        build: async (run, { cx, cz, Y, H, random }) => {
            const mounds = [];
            for (let tries = 0; mounds.length < 7 && tries < 200; tries++) {
                const r = 3 + Math.floor(random() * 3), h = 2 + Math.floor(random() * 2);
                const x = Math.round((random() * 2 - 1) * (H - r - 3)), z = Math.round((random() * 2 - 1) * (H - r - 3));
                if (Math.hypot(x, z) < r + 4) continue; // RED's start stays flat
                mounds.push({ x, z, r, h });
            }
            for (const m of mounds) for (let l = 0; l < m.h; l++) {
                const k = m.r - l;
                await run(`fill ${cx + m.x - k} ${Y + l} ${cz + m.z - k} ${cx + m.x + k} ${Y + l} ${cz + m.z + k} ${l === m.h - 1 ? 'grass_block' : 'dirt'}`);
            }
            const ground = (dx, dz) => Math.max(0, ...mounds.map(m => {
                const d = Math.max(Math.abs(dx - m.x), Math.abs(dz - m.z));
                return d <= m.r ? Math.min(m.h, m.r - d + 1) : 0;
            }));
            return { free: () => true, ground, wall: 7 };
        },
    },

    corridor: {
        title: 'narrow corridor (5 wide, 3 high, roofed)',
        build: async (run, { cx, cz, Y, H }) => {
            await run(`fill ${cx - H} ${Y} ${cz - H} ${cx + H} ${Y + 3} ${cz + H} stone`);
            await run(`fill ${cx - 2} ${Y} ${cz - H} ${cx + 2} ${Y + 2} ${cz + H} air`);
            // the ring folded into the corridor: the same distance, ahead or behind, spread across its width
            const place = (dx, dz) => {
                const d = Math.max(6, Math.min(H - 1, Math.hypot(dx, dz)));
                return [Math.max(-2, Math.min(2, Math.round(dx / Math.max(1, Math.hypot(dx, dz)) * 2.4))), (dz >= 0 ? 1 : -1) * d];
            };
            return { free: (dx) => Math.abs(dx) <= 2, ground: () => 0, place };
        },
    },

    building: {
        title: 'open field, RED given 64 more cobblestone (pillar, wall off, block sight)',
        kit_extra: [['cobblestone', 64, 'hotbar.6']],
        build: async () => open,
    },
};
export const ENV_ORDER = ['open', 'forest', 'water', 'hills', 'corridor', 'building'];

/** Where a mob of a scenario stands in a terrain: its spot, moved to the nearest free column if it is not free. */
export function settle(terrain, at, taken = []) {
    let [dx, dz] = terrain.place ? terrain.place(at[0], at[1]) : at;
    const ok = (x, z) => terrain.free(x, z) && !taken.some(t => sq(t[0] - x) + sq(t[1] - z) < 1);
    if (!ok(dx, dz)) {
        let best = null;
        for (let r = 1; r < 8 && !best; r++) for (let i = -r; i <= r; i++) for (const [x, z] of [[dx + i, dz - r], [dx + i, dz + r], [dx - r, dz + i], [dx + r, dz + i]]) {
            if (!best && Math.abs(x) < 19 && Math.abs(z) < 19 && Math.hypot(x, z) >= 6 && ok(x, z)) best = [x, z];
        }
        if (best) [dx, dz] = best;
    }
    return { at: [dx, dz], dy: terrain.ground(Math.round(dx), Math.round(dz)) };
}
