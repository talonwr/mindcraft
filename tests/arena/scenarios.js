// Gear tiers and fight scenarios for the combat arena. Every position comes from a seeded generator, so a scenario
// with a given seed puts the same mobs in the same places every run; what the mobs then do is not seeded.

// A kit entry is [item, count, slot]. Armor is worn, the shield is in the off hand, the weapon in hotbar slot 0,
// food in slot 8. Every tier carries 32 cobblestone in slot 7, as RED does in play: his pack tactic
// (skills.towerFight) builds up out of reach, and it needs blocks.
const FOOD = ['cooked_beef', 16, 'hotbar.8'];
const BLOCKS = ['cobblestone', 32, 'hotbar.7'];
const armor = (material) => ['helmet', 'chestplate', 'leggings', 'boots'].map((piece, i) =>
    [`${material}_${piece}`, 1, ['armor.head', 'armor.chest', 'armor.legs', 'armor.feet'][i]]);
const SHIELD = ['shield', 1, 'weapon.offhand'];

export const TIERS = {
    none: { title: 'no gear (fists)', kit: [FOOD, BLOCKS] },
    wood: { title: 'wood sword + leather', kit: [['wooden_sword', 1, 'hotbar.0'], ...armor('leather'), FOOD, BLOCKS] },
    stone: { title: 'stone sword + chainmail', kit: [['stone_sword', 1, 'hotbar.0'], ...armor('chainmail'), FOOD, BLOCKS] },
    iron: { title: 'iron sword + iron armor + shield', kit: [['iron_sword', 1, 'hotbar.0'], ...armor('iron'), SHIELD, FOOD, BLOCKS] },
    diamond: { title: 'diamond sword + diamond armor + shield', kit: [['diamond_sword', 1, 'hotbar.0'], ...armor('diamond'), SHIELD, FOOD, BLOCKS] },
    netherite: { title: 'netherite sword + netherite armor + shield', kit: [['netherite_sword', 1, 'hotbar.0'], ...armor('netherite'), SHIELD, FOOD, BLOCKS] },
    // (climb) the *_nb tiers are gone: blocks (64 cobblestone or none) are a dimension of the suite (suite.json)
};
export const TIER_ORDER = ['none', 'wood', 'stone', 'iron', 'diamond', 'netherite'];

// What a kind fights with: a summon with NBT of its own gets none of its natural gear
const HELD = { skeleton: 'bow', stray: 'bow', drowned: 'trident', pillager: 'crossbow', vindicator: 'iron_axe', wither_skeleton: 'stone_sword' };

/** A small seeded generator (mulberry32 over a hash of the seed text). */
export function rng(seed) {
    let h = 1779033703 ^ seed.length;
    for (let i = 0; i < seed.length; i++) { h = Math.imul(h ^ seed.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); }
    let a = h >>> 0;
    return () => {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** [dx, dz] at a distance from the centre, at an angle in degrees (0 = south, +z). */
const polar = (r, deg) => [Math.round(r * Math.sin(deg * Math.PI / 180) * 10) / 10, Math.round(r * Math.cos(deg * Math.PI / 180) * 10) / 10];

/** n mobs of a kind scattered round RED between two distances. */
function ring(random, n, type, rmin, rmax, extra = {}) {
    return Array.from({ length: n }, () => ({ type, at: polar(rmin + random() * (rmax - rmin), random() * 360), ...extra }));
}

/** The NBT a mob is summoned with: tagged, persistent, its weapon, and a long follow range so it comes for RED. */
export function mobNbt(mob) {
    const parts = ['Tags:["arena_mob"]', 'PersistenceRequired:1b'];
    const held = mob.held ?? HELD[mob.type];
    if (held) parts.push(`equipment:{mainhand:{id:"minecraft:${held}",count:1}}`);
    if (mob.baby) parts.push('IsBaby:1b');
    if (mob.type !== 'ghast' && mob.type !== 'wither') parts.push('attributes:[{id:"minecraft:follow_range",base:48.0}]');
    if (mob.nbt) parts.push(mob.nbt);
    return `{${parts.join(',')}}`;
}

/** n mobs of a kind spread round RED between two distances, never two within gap blocks of each other (a pack
 * summoned on top of itself pushes, suffocates and falls out of the arena: horde20 was a clump, cleared in 1.3 s). */
function spread(random, n, type, rmin, rmax, gap, extra = {}) {
    const out = [];
    for (let tries = 0; out.length < n && tries < 4000; tries++) {
        const at = polar(rmin + random() * (rmax - rmin), random() * 360);
        if (out.some(m => Math.hypot(m.at[0] - at[0], m.at[1] - at[1]) < gap)) continue;
        out.push({ type, at, ...extra });
    }
    return out;
}

const zombies = (random, n, babies) => [...ring(random, n - babies, 'zombie', 11, 17), ...ring(random, babies, 'zombie', 11, 17, { baby: true })];

// scenario: title, timeout (s), mobs(random) => [{type, at:[dx,dz], dy?, baby?, held?, nbt?}], golem (an iron golem
// near RED that he must never hit), kit_extra (added to the tier's kit), video (record it by default when --record)
export const SCENARIOS = {
    horde5: { title: 'Zombie horde x5 (1 baby)', timeout: 90, mobs: (r) => zombies(r, 5, 1) },
    horde10: { title: 'Zombie horde x10 (3 babies)', timeout: 120, mobs: (r) => zombies(r, 10, 3) },
    horde20: { title: 'Zombie horde x20 (6 babies), spread 2+ blocks apart over 10-19', timeout: 180,
        mobs: (r) => spread(r, 20, 'zombie', 10, 19, 2.2).map((m, i) => (i < 6 ? { ...m, baby: true } : m)) },
    skeleton_ring: {
        title: 'Skeleton ring x20', timeout: 180,
        mobs: () => Array.from({ length: 20 }, (_, i) => ({ type: 'skeleton', at: polar(15, i * 18) })),
    },
    creeper_skeleton: {
        title: 'Creeper walks in, skeleton shoots from the side', timeout: 90,
        mobs: (r) => [{ type: 'creeper', at: polar(13, 180 + (r() - 0.5) * 30) }, { type: 'skeleton', at: polar(16, 90 + (r() - 0.5) * 30) }],
    },
    golem_horde: {
        title: 'Zombie horde x10 with an iron golem beside RED (never hit it)', timeout: 120, golem: true,
        mobs: (r) => zombies(r, 10, 3),
    },
    pillagers: {
        title: 'Pillager patrol (4 pillagers, 1 vindicator)', timeout: 120,
        mobs: (r) => [...ring(r, 4, 'pillager', 13, 17), ...ring(r, 1, 'vindicator', 14, 16)],
    },
    drowned_land: { title: 'Drowned on land x6 (all with tridents)', timeout: 120,
        mobs: (r) => [...ring(r, 4, 'drowned', 11, 17, { held: null }), ...ring(r, 2, 'drowned', 12, 16)] },
    endermen: {
        title: 'Endermen x3 (provoked)', timeout: 120,
        // provoked: angry at the nearest player from the start (set by the runner once RED is placed)
        mobs: (r) => ring(r, 3, 'enderman', 8, 12, { provoke: true }),
    },
    // (Talon 2026-12-22) the archer fights again with a bow and 64 arrows in RED's kit: group archers-bow
    skeleton_ring_bow: {
        title: 'Skeleton ring x20, RED with a bow', timeout: 180, kit_extra: [['bow', 1, 'hotbar.1'], ['arrow', 64, 'hotbar.2']],
        mobs: () => Array.from({ length: 20 }, (_, i) => ({ type: 'skeleton', at: polar(15, i * 18) })),
    },
    creeper_skeleton_bow: {
        title: 'Creeper walks in, skeleton shoots from the side, RED with a bow', timeout: 90, kit_extra: [['bow', 1, 'hotbar.1'], ['arrow', 64, 'hotbar.2']],
        mobs: (r) => [{ type: 'creeper', at: polar(13, 180 + (r() - 0.5) * 30) }, { type: 'skeleton', at: polar(16, 90 + (r() - 0.5) * 30) }],
    },
    pillagers_bow: {
        title: 'Pillager patrol (4 pillagers, 1 vindicator), RED with a bow', timeout: 120, kit_extra: [['bow', 1, 'hotbar.1'], ['arrow', 64, 'hotbar.2']],
        mobs: (r) => [...ring(r, 4, 'pillager', 13, 17), ...ring(r, 1, 'vindicator', 14, 16)],
    },
    // (Talon 2026-12-22, 8:55 PM) the bow toggle on every ground fight: the melee fights again with a bow and 64 arrows
    horde5_bow: { title: 'Zombie horde x5 (1 baby), RED with a bow', timeout: 90, kit_extra: [['bow', 1, 'hotbar.1'], ['arrow', 64, 'hotbar.2']], mobs: (r) => zombies(r, 5, 1) },
    horde10_bow: { title: 'Zombie horde x10 (3 babies), RED with a bow', timeout: 120, kit_extra: [['bow', 1, 'hotbar.1'], ['arrow', 64, 'hotbar.2']], mobs: (r) => zombies(r, 10, 3) },
    horde20_bow: { title: 'Zombie horde x20 (6 babies), spread 2+ blocks apart over 10-19, RED with a bow', timeout: 180, kit_extra: [['bow', 1, 'hotbar.1'], ['arrow', 64, 'hotbar.2']],
        mobs: (r) => spread(r, 20, 'zombie', 10, 19, 2.2).map((m, i) => (i < 6 ? { ...m, baby: true } : m)) },
    golem_horde_bow: {
        title: 'Zombie horde x10 with an iron golem beside RED (never hit it), RED with a bow', timeout: 120, golem: true, kit_extra: [['bow', 1, 'hotbar.1'], ['arrow', 64, 'hotbar.2']],
        mobs: (r) => zombies(r, 10, 3),
    },
    drowned_land_bow: { title: 'Drowned on land x6 (all with tridents), RED with a bow', timeout: 120, kit_extra: [['bow', 1, 'hotbar.1'], ['arrow', 64, 'hotbar.2']],
        mobs: (r) => [...ring(r, 4, 'drowned', 11, 17, { held: null }), ...ring(r, 2, 'drowned', 12, 16)] },
    endermen_bow: {
        title: 'Endermen x3 (provoked), RED with a bow', timeout: 120, kit_extra: [['bow', 1, 'hotbar.1'], ['arrow', 64, 'hotbar.2']],
        mobs: (r) => ring(r, 3, 'enderman', 8, 12, { provoke: true }),
    },
    blazes: {
        title: 'Blazes x3', timeout: 120, kit_extra: [['bow', 1, 'hotbar.1'], ['arrow', 64, 'hotbar.2']],
        mobs: (r) => ring(r, 3, 'blaze', 10, 14, { dy: 3 }),
    },
    ghast: {
        title: 'Ghast fireballs', timeout: 120, kit_extra: [['bow', 1, 'hotbar.1'], ['arrow', 64, 'hotbar.2']],
        mobs: (r) => [{ type: 'ghast', at: polar(18, r() * 360), dy: 12 }],
    },
    wither: {
        title: 'The Wither', timeout: 240, kit_extra: [['bow', 1, 'hotbar.1'], ['arrow', 64, 'hotbar.2']],
        mobs: () => [{ type: 'wither', at: [0, 14], dy: 2 }],
    },
};

// The suites. "core" is the baseline Talon asked for first: every horde at every tier, the skeleton ring and
// the creeper with a skeleton. "extra" are the other scenarios of his note.
export const SUITES = {
    core: { scenarios: ['horde5', 'horde10', 'horde20', 'skeleton_ring', 'creeper_skeleton', 'golem_horde'], tiers: TIER_ORDER },
    hordes: { scenarios: ['horde5', 'horde10', 'horde20'], tiers: TIER_ORDER },
    extra: { scenarios: ['pillagers', 'drowned_land', 'endermen', 'blazes', 'ghast', 'wither'], tiers: ['iron', 'diamond', 'netherite'] },
};
