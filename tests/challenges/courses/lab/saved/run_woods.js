import { seeded } from '../../../lib/cell.js';
import { mob, range } from '../../../lib/parts.js';
import { field } from './_field.js';

// not run_night again with the numbers changed: thick woods, the enemies wherever a seed puts them, and a
// shield and armor on the bot, which base handles differently (with a shield it never passes a creeper by)
const LINE = 20;
export default {
    about: 'Cross 100 blocks of thick woods at night in iron armor with a sword and shield. Twenty enemies stand where a seed put them.',
    seen: 'RED on Talon\'s server, 2026-12-16 11:04 to 11:18 PM, in the dark oak forest: walks broken off for every creeper.',
    author: 'Red', date: '2026-12-16',
    before: 'base 9/14 arrived, dead in 5, 57 s and 31 to 36 damage a run',
    tags: ['travel'],
    size: [110, 12, 41], start: [3, 3, LINE], goal: { reach: [105, 3, LINE], radius: 3 }, fatal: true, time: 'midnight', difficulty: 'normal',
    kit: [['iron_sword', 1], ['cooked_beef', 8], ['shield', 1, 'weapon.offhand'], ['iron_chestplate', 1, 'armor.chest'], ['iron_helmet', 1, 'armor.head']],
    timeout: 150,
    build(b) {
        field(b, 'run_woods', this.size, 2, [[3, LINE], [105, LINE]]);
        const rng = seeded(20261216);
        for (let i = 0; i < 60; i++) { // more trees
            const x = rng.int(8, 100), z = rng.int(2, 38);
            b.fill(x, 3, z, x, 7, z, 'dark_oak_log', 'replace air');
            b.fill(x - 2, 7, z - 2, x + 2, 8, z + 2, 'dark_oak_leaves[persistent=true]', 'replace air');
        }
        const kinds = ['creeper', 'creeper', 'zombie', 'zombie', 'zombie', 'skeleton', 'spider'];
        for (let i = 0; i < 20; i++) {
            const x = rng.int(14, 98), z = rng.int(LINE - 9, LINE + 9), kind = rng.pick(kinds);
            b.carve(x, 3, z, x, 4, z);
            mob(b, kind, x, 3, z, kind === 'zombie' ? range(24) : '');
        }
    },
};
