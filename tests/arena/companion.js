// The companion: a second player in the fight, a scripted mineflayer bot (not RED's code), at a skill level.
//   hiding   stands in a 1-wide hole, 2 deep, beside RED's start and never fights (Talon hiding while RED fights); no gear
//   novice   wanders, turns to what is near and swings slowly (1 in 2 at the air), panics and runs under 10 health
//   average  walks at the nearest hostile within 16, hits with the sword at its pace, eats under 14, backs off under 8
//   skilled  as average, plus: the most hurt in reach first, crit jumps, shield up between swings, strafes, eats under 16
// Mobs target it as they target any player (nearest; follow range 48). RED must protect it and never hit it.
// Locked file (harness_hash).

import mineflayer from 'mineflayer';
import pf from 'mineflayer-pathfinder';

const HOSTILE = new Set(['zombie', 'husk', 'drowned', 'skeleton', 'stray', 'creeper', 'spider', 'pillager', 'vindicator', 'enderman', 'blaze', 'ghast', 'wither', 'wither_skeleton', 'witch', 'slime', 'zombie_villager', 'bogged']);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
export const COMPANION_LEVELS = ['none', 'hiding', 'novice', 'average', 'skilled'];

export class Companion {
    constructor({ host, port, username }) { this.opts = { host, port, username, auth: 'offline' }; this.username = username; this.level = 'none'; }

    async start() {
        this.bot = mineflayer.createBot({ ...this.opts, viewDistance: 'tiny' });
        globalThis.__redClock?.attach(this.bot); globalThis.__redTickEnd?.(this.bot);
        this.bot.loadPlugin(pf.pathfinder);
        await new Promise((resolve, reject) => { this.bot.once('spawn', resolve); this.bot.once('error', reject); this.bot.once('kicked', r => reject(new Error(`companion kicked: ${JSON.stringify(r)}`))); });
        this.bot.on('error', () => {});
        this.bot.on('end', () => { this.ended = true; });
        this.timer = setInterval(() => this.tick().catch(() => {}), 100);
    }

    /** Sets the level for the next fight (the runner places, equips and heals it over RCON). */
    begin(level) { this.level = level; this.last_swing = 0; this.wander_at = 0; this.busy = false; this.panic_until = 0; this.strafe = 1; this.strafe_at = 0; this.bot.clearControlStates(); try { this.bot.pathfinder.setGoal(null); } catch {} }
    end() { this.level = 'idle'; try { this.bot.clearControlStates(); this.bot.pathfinder.setGoal(null); this.bot.deactivateItem(); } catch {} }

    hostiles(range) {
        const me = this.bot.entity.position;
        return Object.values(this.bot.entities).filter(e => e !== this.bot.entity && HOSTILE.has(e.name) && e.isValid !== false && e.position.distanceTo(me) <= range)
            .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
    }

    async tick() {
        const bot = this.bot, L = this.level;
        if (!bot?.entity || this.busy || !['novice', 'average', 'skilled'].includes(L) || bot.health <= 0) return;
        const now = Date.now(), me = bot.entity.position;
        const near = this.hostiles(16), reach = near.filter(e => e.position.distanceTo(me) <= 3.2);
        const food = bot.inventory.items().find(i => /cooked|bread|steak|apple/.test(i.name));
        const sword = bot.inventory.items().find(i => /_sword$/.test(i.name));
        const cooldown = L === 'novice' ? 1200 : !sword ? 300 : /wooden|stone/.test(sword.name) ? 625 : 625;
        if (L === 'novice') {
            if (bot.health < 10 && near.length) this.panic_until = now + 3000;
            if (now < this.panic_until && near.length) { // runs straight away from the nearest
                const e = near[0]; await bot.lookAt(me.offset(me.x - e.position.x, 0, me.z - e.position.z).offset(0, 1.6, 0), true);
                bot.setControlState('forward', true); bot.setControlState('sprint', true); bot.setControlState('jump', bot.entity.isCollidedHorizontally); return;
            }
            bot.setControlState('sprint', false);
            if (reach.length) { bot.setControlState('forward', false); await bot.lookAt(reach[0].position.offset(0, reach[0].height * 0.8, 0), true);
                if (now - this.last_swing > cooldown) { this.last_swing = now; if (Math.random() < 0.5) bot.attack(reach[0]); else bot.swingArm(); } return; }
            if (now > this.wander_at) { this.wander_at = now + 2000 + Math.random() * 2000; await bot.look(Math.random() * 2 * Math.PI, 0, true); bot.setControlState('forward', Math.random() < 0.6); }
            bot.setControlState('jump', bot.entity.isCollidedHorizontally); return;
        }
        // average / skilled
        const eat_below = L === 'skilled' ? 16 : 14, back_below = L === 'skilled' ? 6 : 8;
        if (food && bot.health < eat_below && bot.food < 20 && !reach.length) { this.busy = true; try { bot.clearControlStates(); await bot.equip(food, 'hand'); await bot.consume(); } catch {} finally { this.busy = false; } return; }
        if (sword && bot.heldItem?.name !== sword.name) { this.busy = true; try { await bot.equip(sword, 'hand'); } catch {} finally { this.busy = false; } }
        if (bot.health < back_below && near.length) { // backs off from the nearest
            try { bot.pathfinder.setGoal(null); } catch {}
            const e = near[0]; await bot.lookAt(me.offset(me.x - e.position.x, 0, me.z - e.position.z).offset(0, 1.6, 0), true);
            bot.setControlState('forward', true); bot.setControlState('sprint', true); bot.setControlState('jump', bot.entity.isCollidedHorizontally); return;
        }
        bot.setControlState('sprint', false);
        if (!near.length) { bot.clearControlStates(); try { bot.deactivateItem(); } catch {} return; }
        const target = L === 'skilled' && reach.length ? reach.slice().sort((a, b) => (a.health ?? a.metadata?.[9] ?? 20) - (b.health ?? b.metadata?.[9] ?? 20))[0] : near[0];
        const d = target.position.distanceTo(me);
        await bot.lookAt(target.position.offset(0, target.height * 0.8, 0), true);
        if (d > 3) { try { bot.pathfinder.setGoal(new pf.goals.GoalFollow(target, 2), true); } catch {} return; }
        try { bot.pathfinder.setGoal(null); } catch {}
        const since = now - this.last_swing;
        const shield = L === 'skilled' && bot.inventory.slots[45]?.name === 'shield';
        if (since >= cooldown) {
            if (L === 'skilled' && bot.entity.onGround && sword && since < cooldown + 400) { bot.setControlState('jump', true); await sleep(250); bot.setControlState('jump', false); } // crit: hit on the way down
            if (shield) try { bot.deactivateItem(); } catch {}
            this.last_swing = Date.now(); bot.attack(target); return;
        }
        if (shield && since < cooldown - 200) try { bot.activateItem(true); } catch {}
        if (L === 'skilled') { if (now > this.strafe_at) { this.strafe = -this.strafe; this.strafe_at = now + 700 + Math.random() * 600; } bot.setControlState(this.strafe > 0 ? 'left' : 'right', true); bot.setControlState(this.strafe > 0 ? 'right' : 'left', false); }
        bot.setControlState('back', d < 2); bot.setControlState('forward', d > 2.8);
    }

    async stop() { clearInterval(this.timer); try { this.bot?.quit(); } catch {} await sleep(200); }
}
