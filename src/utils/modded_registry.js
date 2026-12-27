// Blocks and items the bot's game data does not know: the ones a modded server adds (Farmer's Delight on Boats 'N
// Hoes). A Fabric server keeps the vanilla ids as they are and numbers its mods' block states and items after them,
// so anything past the last vanilla id is a mod's.
//
// Unknown block states: prismarine-block makes an unnamed, empty block of a state id it does not know, so the bot
// fell into a cooking pot, walked through a stove and planned paths through a crate. Here every state id past the
// last vanilla one belongs to one made-up block, unknown_block: a full solid cube that cannot be dug. Physics stands
// on it and bumps into it, the pathfinder goes round it and never digs it (it may be a player's kitchen), and the bot
// can see and name it. It covers every id the chunk format can hold at the same width (2^bits - 1), so a mod can never
// change how many bits a chunk's block states take.
//
// Unknown items need nothing here: prismarine-item already makes one an item named 'unknown' (an unnamed item, one
// to a stack) instead of failing.

export const UNKNOWN_BLOCK = 'unknown_block';

const FULL_CUBE = [[0, 0, 0, 1, 1, 1]];

/**
 * Adds unknown_block to a minecraft-data object (the one bot.registry shares its tables with). Safe to call more than
 * once and for any version.
 * @param {object} mcdata - require('minecraft-data')(version)
 * @returns {object|null} the unknown block's entry, or null if the data has no block states (very old versions)
 */
export function addUnknownBlocks(mcdata) {
    if (!mcdata?.blocksArray || !mcdata.blocksByStateId) return null;
    const known = mcdata.blocksByName[UNKNOWN_BLOCK];
    if (known) return known;

    let maxState = 0;
    let maxId = 0;
    for (const block of mcdata.blocksArray) {
        if (block.maxStateId > maxState) maxState = block.maxStateId;
        if (block.id > maxId) maxId = block.id;
    }
    if (!(maxState > 0)) return null;
    const bits = Math.ceil(Math.log2(maxState + 1));
    const lastState = 2 ** bits - 1;
    if (lastState <= maxState) return null;

    const block = {
        id: maxId + 1,
        name: UNKNOWN_BLOCK,
        displayName: 'Unknown (modded) block',
        hardness: -1,
        resistance: 3600000,
        stackSize: 64,
        diggable: false,
        material: 'default',
        transparent: false,
        emitLight: 0,
        filterLight: 15,
        defaultState: maxState + 1,
        minStateId: maxState + 1,
        maxStateId: lastState,
        states: [],
        drops: [],
        boundingBox: 'block',
        shapes: FULL_CUBE,
        unknown: true,
    };
    mcdata.blocksArray.push(block);
    mcdata.blocks[block.id] = block;
    mcdata.blocksByName[block.name] = block;
    for (let state = block.minStateId; state <= lastState; state++) mcdata.blocksByStateId[state] = block;
    // prismarine-block takes a block's shape from here when it loads
    const shapes = mcdata.blockCollisionShapes;
    if (shapes?.blocks && shapes.shapes) {
        let fullId = shapes.blocks.stone;
        if (Array.isArray(fullId)) fullId = fullId[0];
        if (fullId !== undefined) shapes.blocks[block.name] = fullId;
    }
    return block;
}

/** True for the made-up block that stands for a modded block state the bot does not know. */
export function isUnknownBlock(block) {
    return !!block && block.name === UNKNOWN_BLOCK;
}
