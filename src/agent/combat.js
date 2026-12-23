import * as skills from './library/skills.js';
import * as world from './library/world.js';
import * as mc from '../utils/mcdata.js';
import { faceForHit, noteHit } from './reflexes.js';
import { S as FIGHT } from './fight/settings.js';
import * as pieces from './fight/pieces/index.js'; // (lab) option pieces: nothing happens unless one is on
import settings from './settings.js';
import { say, execute } from './modes.js'; // (modes.js imports this file too: neither uses the other until a mode updates)

// (z1) What to do about the enemies around the bot is one decision, and three modes act on it:
//   self_preservation  gets the bot away: when it is too hurt to fight on, has nothing to fight with, or is shot
//                      at by what it can not answer
//   self_defense       answers from where the bot stands: hits what is in reach, shoots what is in sight. (Its
//                      reflexes, in reflexes.js, raise the shield, bat a fireball back and hit a phantom.)
//   aggression         goes to an enemy that there is a walk to and fights it, or builds up out of a pack's reach
// It is worked out once for each round of the modes, by whichever of them asks first, and the one it falls to
// claims it (`actOnCombat`, below). With a mode off, its part is not done: the bot with aggression off stays
// where it is and hits what comes to it, the bot with self_preservation off fights on however hurt. With
// self_defense off, aggression does the shooting too. A fight that has paused the modes (the skills pause
// self_defense and aggression together) is left alone by all three.
export const combat = {
    cornered_until: 0,
    strike_at: 0,
    tower_at: 0,
    action: '', // the action that was running at the last round, and since when
    action_since: 0,
    seen_at: [], // where the bot was at the last few rounds, to tell whether it is getting anywhere
    round: -1,
    plan: null,
    by: null, // the mode that claimed the last plan: while it is at it, nothing new is decided

    async decide(agent) {
        const round = agent.bot.modes.round;
        if (this.round !== round) {
            this.round = round;
            this.plan = null;
            if (!this.by?.active) this.plan = await this.work(agent);
        }
        return this.plan;
    },

    /**
     * For a mode's update: what was decided, if it is this mode's to do, as {message, run}, and null if not. The
     * mode that claims it is taken to be doing it from here on: nothing new is decided until it is done.
     */
    async claim(mode, agent) {
        const plan = await this.decide(agent);
        if (!plan || plan.owner !== mode.name) return null;
        this.plan = null;
        this.by = mode;
        return {
            message: plan.message,
            run: async () => {
                agent.bot.in_combat = true; // for the action manager: this is a fight, whichever mode it runs as
                try { await plan.run(); } finally { agent.bot.in_combat = false; }
            },
        };
    },

    async work(agent) {
        const modes = agent.bot.modes;
        if (modes.isPaused('self_defense') || modes.isPaused('aggression')) return null;
        const defends = modes.isOn('self_defense'), goes = modes.isOn('aggression'), flees = modes.isOn('self_preservation');
        if (!defends && !goes) return null;
        const shooter = defends ? 'self_defense' : 'aggression';
        const bot = agent.bot;
        const now = Date.now();
        combat.seen_at = combat.seen_at.filter(seen => now - seen.time < 1500);
        const covered = combat.seen_at.length > 0 ? combat.seen_at[0].pos.distanceTo(bot.entity.position) : 0;
        const moving = covered > 1.5;
        combat.seen_at.push({ time: now, pos: bot.entity.position.clone() });
        if (agent.actions.currentActionLabel !== combat.action) {
            combat.action = agent.actions.currentActionLabel;
            combat.action_since = now;
        }
        if (pieces.anyOn) { const p = await pieces.plan(agent, { bot, now, defends, goes, flees, shooter }); if (p) return p; } // (lab) a piece may take the round
        // (run) A bot on its way somewhere, at a run, is not taken off its way to fight. It was: a creeper within
        // six blocks, an arrow, a blow, each ended the walk for a fight in the open, and a walk of 650 blocks at
        // night was ten fights and a death (RED, 2026-12-16). What it is sent for is to get there. Its way bends
        // round what is on it (skills.threatsNear), it runs faster than anything that walks, it hits what comes
        // within reach in passing, and it fights only what holds it up: an enemy at it while it is not getting on.
        // Where the next steps dig or build it is not at a run, and all is as before
        // (red) A walk that has only just begun counts as a run for its first seconds, before it has moved: not while
        // the bot is being hurt. Then it was standing still where the walk took up again after a reflex, working out
        // its way with a skeleton shooting it, "at a run", and died there (2026-12-22, 4 health)
        const hit_lately = now - bot.lastDamageTime < 3000;
        const running = TRAVEL.includes(agent.actions.currentActionLabel) && (!!bot.dashing || (!bot.pathfinder.workAhead?.()
            && (moving || (now - combat.action_since < 2500 && !hit_lately)))); // (dashing: skills.grabDrops, which stops and turns among them)

        // (from m5c) an archer need not be near or have a way to the bot to hurt it. with a bow, and nothing in
        // its face, an idle bot answers every archer that has it in sight
        if (agent.isIdle() && skills.canShoot(bot) && !world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), 5)
            && !world.getNearestEntityWhere(bot, entity => entity.name === 'creeper', 7)
            && skills.archersInSight(bot, 32).length > 0 && !skills.walkerArrives(bot) && !skills.creeperComing(bot)) { // (y2e) not with a walker about to arrive, and a creeper on its way is shot first
            return { owner: shooter, message: 'Archers! Shooting back.', run: async () => {
                await skills.fightArchers(agent.bot, !goes);
            } };
        }

        // a ghast or a blaze in sight is shot at: a sword does not reach it, and it needs no way to the bot.
        // an idle bot answers any within range, a busy one when it is hit or the thing is near
        // (y2e) and an idle bot with a bow does not wait for what walks at it to arrive: it shoots it on its way,
        // a creeper first, and has the sword out when it is a few steps off
        const flyers = skills.canShoot(bot) ? skills.flyersInSight(bot, 48) : [];
        const walkers = skills.canShoot(bot) && agent.isIdle() ? skills.walkersToShoot(bot) : [];
        if ((walkers.length || (flyers.length && (agent.isIdle() || now - bot.lastDamageTime < 5000 || flyers[0].position.distanceTo(bot.entity.position) < 24)))
            && !world.getNearestEntityWhere(bot, entity => mc.isHostile(entity) && !skills.isFlyer(entity), 5)
            && !world.getNearestEntityWhere(bot, entity => entity.name === 'creeper', 7)
            && !(agent.isIdle() && skills.canShoot(bot) && skills.walkerArrives(bot))) {
            const idle = agent.isIdle();
            return { owner: shooter, message: walkers.length ? `A ${walkers[0].name} coming! Shooting it on its way.` : `A ${flyers[0].name}! Shooting it down.`, run: async () => {
                if (FIGHT.tactics.use_bow.on) await skills.shootFlyers(agent.bot, skills.RETREAT_HEALTH, idle);
            } };
        }

        // a pack of walkers, more than the bot should take on where it stands: three blocks up none of them
        // reaches it, and it reaches them. A busy bot is taken off its work for this: two piglins take an
        // unarmoured bot from full health to dead in under a second, and it used to work on until it was hit
        if (goes && !running && now - (combat.tower_at ?? 0) > 4000 && skills.shouldTower(bot)) {
            combat.tower_at = now;
            return { owner: 'aggression', message: 'Too many to fight down here. Building up out of reach.', run: async () => {
                bot.towering = true; // (y2a) see self_preservation
                let how = 'failed';
                try { how = await skills.towerFight(agent.bot); } finally { bot.towering = false; }
                if (how === 'failed' || how === 'fell' || how === 'hurt') await skills.avoidEnemies(agent.bot, 24, 15);
                combat.tower_at = Date.now();
            } };
        }

        // (arena) archers on all sides: out of the middle of them to a corner, where the shield faces them all
        if (goes && !running && now - (combat.corner_at ?? 0) > 1000 && skills.archersAround(bot)) {
            combat.corner_at = now;
            return { owner: 'aggression', message: 'Archers all round! Getting them all in front of my shield.', run: async () => {
                await skills.shieldCorner(agent.bot);
                combat.corner_at = Date.now();
            } };
        }

        // (y1a) phantoms about and no bow: the sword is the answer, in the hand before one swoops. The reflex
        // that hits a phantom in reach hits with whatever is held
        if (agent.isIdle() && !skills.canShoot(bot) && skills.hasMeleeWeapon(bot) && !/sword|_axe/.test(bot.heldItem?.name ?? '')
            && world.getNearestEntityWhere(bot, entity => entity.name === 'phantom', 48)) {
            const items = bot.inventory.items();
            const weapon = skills.bestWeapon(bot, false);
            if (weapon) try { await bot.equip(weapon, 'hand'); } catch (err) { /* next time */ }
        }

        // check any creeper within 6 blocks first (even if another mob is nearer), then nearest hostile, then an archer in sight
        // a slime or a magma cube that is not an enemy (skills.farCube: with aggression off, one that has not hurt
        // the bot) is swiped at in reach where the bot stands, whatever it is doing, and not gone after
        const cube = world.getNearestEntityWhere(bot, entity => (entity.name === 'slime' || entity.name === 'magma_cube') && skills.farCube(bot, entity), 3.2);
        if (cube && now - combat.strike_at >= 600) {
            combat.strike_at = now;
            await strike(bot, cube);
        }

        const near_creeper = world.getNearestEntityWhere(bot, entity => entity.name === 'creeper', 6);
        // a blaze shoots from far further than 16, from a platform there is no way to. An idle bot that has just
        // been hit looks that far for what did it, and gets out of its sight (with a bow it was shot at above)
        const near_archer = skills.archerInSight(bot, 16);
        const far_shooter = !near_archer && agent.isIdle() && now - bot.lastDamageTime < 5000 ? skills.archerInSight(bot, 40) : null;
        const archer_vis = near_archer ?? far_shooter;
        // (y1a) not a ghast or a phantom in the air: with no bow there is nothing to do about it but go on, and
        // "getting away" from a ghast that shoots 64 blocks took the bot off its bridge and back again each time
        // what is within 8 blocks is answered, and no further: going out to an enemy that is no danger where the
        // bot stands is a decision, and the model's. (y2e had an idle, armed bot go to what was within 24: it left
        // a house by its open door, and dug out of a shelter, to fight what could not reach it.)
        const seek = 8;
        // (red) mc.isFoe, not mc.isHostile: a neutral mob (an enderman, a piglin, a zombified piglin, a wolf, a golem...)
        // or a spider in daylight is fought, or hit in passing, only once it has gone for the bot itself
        const enemy = near_creeper ?? world.getNearestEntityWhere(bot, entity => mc.isFoe(entity) && !skills.aloft(bot, entity) && !skills.farCube(bot, entity) && entity.name !== 'phantom'
            && (entity.name !== 'creeper' || entity.position.distanceTo(bot.entity.position) < 8), seek) ?? archer_vis;
        // (red) a friend under attack within 16 blocks is stood up for, on a walk, following, or at work: see friendUnderAttack
        const friend = (goes || defends) && !near_creeper && (!enemy || enemy.position.distanceTo(bot.entity.position) > 4)
            && now - (combat.friend_at ?? 0) > 1500 ? await friendUnderAttack(agent) : null;
        if (friend) {
            combat.friend_at = now;
            return { owner: goes ? 'aggression' : 'self_defense', message: `Defending ${friend.player} from the ${friend.mob.name}!`, run: async () => {
                await skills.defendPlayer(agent.bot, friend.mob, friend.player, skills.RETREAT_HEALTH);
                combat.friend_at = Date.now();
                combat.action = null; // whatever runs next is new, even the same action given again
            } };
        }
        if (!enemy) return null;
        await skills.shieldToOffhand(bot); // (red) the shield reflex and the creeper stand need it in the off hand
        // (from m5c) walled in, nothing reaches the bot. without a weapon, or hurt, it does not break out to fight
        // what stands outside (an enemy against the wall counts as a clear path, being within a block)
        const sheltered = skills.isSheltered(bot);
        if (sheltered && (!skills.hasMeleeWeapon(bot) || bot.health < 14)) return null;
        // walled in, it stays in whatever its health: it comes out when it is told to do something
        const come_out = false;
        const hurt = now - bot.lastDamageTime < 3000;
        const under_fire = hurt && !!archer_vis;
        // with no sword or axe, an archer or a creeper is not fought: the bot gets out of its sight or away
        // a busy bot is only taken off its work for that once it is hit or the enemy is close
        // (being cornered changes nothing here: fists do not get a bot out of that corner)
        // (run) nor at a run: with empty hands the bot's legs are all it has, and they were taking it where it was going
        const outmatched = skills.outmatched(bot, enemy) && !(running && bot.health > 5) &&
            (agent.isIdle() || hurt || bot.entity.position.distanceTo(enemy.position) < 6);
        const bow_answer = !near_creeper && skills.canShoot(bot) && skills.archersInSight(bot, 24).length > 0;
        // (y2a) not to a blaze that hangs over a drop: isClearPath calls a bridge built out to it a way, and the
        // bot left the bridge it was on to build one toward the blaze
        // (z1) and not by a way that is no walk: down a hole, down a ladder, over a gap, round by a long tunnel. The
        // pathfinder finds those, and a bot that took one to a pack was among them with no way back. What is at
        // the end of such a way comes to the bot or stays where it is (world.isEasyPath)
        const path_clear = outmatched ? true : enemy !== far_shooter && !skills.inMidAir(bot, enemy) && await world.isEasyPath(bot, enemy, enemy === archer_vis ? 3 : 1); // a far shooter is not walked to. (z1) an archer is dropped down to as before: it does not come to the bot
        const unreachable_archer = !outmatched && !bow_answer && !!archer_vis && enemy === archer_vis && !path_clear && (agent.isIdle() || hurt);
        const clear = outmatched || path_clear || (bow_answer && enemy === archer_vis) || unreachable_archer || come_out;
        // (y1a) A bot on its way somewhere goes on under fire, hitting what it passes, in two cases. At a run: it
        // is out of an archer's range in seconds and harder to hit than one that stops in the open to fight
        // three of them. And when there is no answer to the shooter (no bow, no way to it): "getting away"
        // then took the bot off its bridge and back on, again and again, in the shooter's sight all the while.
        // Not when it is badly hurt: then it gets away as before
        // (y2a) Badly hurt it goes on all the same when there is nowhere near to get out of their sight: the way
        // back is through the same fire, and a bot that turned round at 7 health died on it
        // (in an archer's sight, hit in the last seconds or not: the next arrow is on its way)
        // Going on is for a way that is a run. Where the next steps dig or build, the bot stands with its back
        // to an archer it could walk up to: that one is fought first, as base does. Hurt as well, with nowhere
        // to hide and no running on, the fight is all there is, as when cornered: going on, it died at the work
        // (red) An archer near, with a way to it, a weapon in hand and nowhere near to get out of its sight: the bot
        // closes in and fights it, however hurt. Running from a skeleton across the open is an arrow a second in
        // the back for as long as the run lasts (RED died so at 4 health, 2026-12-22); ten blocks are two seconds
        // of a sprint, and the rush (skills.meleeFight) comes in at a slant.
        const rush_archer = !outmatched && !!archer_vis && enemy === archer_vis && enemy !== far_shooter && path_clear && skills.hasMeleeWeapon(bot)
            && bot.entity.position.distanceTo(enemy.position) <= 10 && bot.health >= 3 && skills.nowhereToHide(bot);
        // a bot that is getting on at a healthy run goes on as before (it is out of range in seconds); one that is
        // standing, or badly hurt, turns on the archer
        const rush_now = rush_archer && (!moving || bot.health < skills.RETREAT_HEALTH);
        if (rush_now && bot.health < skills.RETREAT_HEALTH) combat.cornered_until = Math.max(combat.cornered_until, now + 8000);
        const travelling = !!archer_vis && TRAVEL.includes(agent.actions.currentActionLabel);
        const slow_ahead = travelling && !unreachable_archer && !!bot.pathfinder.workAhead?.();
        const exposed = travelling && bot.health < skills.RETREAT_HEALTH && skills.nowhereToHide(bot);
        const stand = exposed && slow_ahead && !outmatched;
        if (stand) combat.cornered_until = Math.max(combat.cornered_until, now + 10000);
        const go_on = !rush_now && travelling && !slow_ahead && (bot.health >= skills.RETREAT_HEALTH ? under_fire && (covered > 3.5 || now - combat.action_since < 2500 || unreachable_archer) // (the walk may have only just begun)
            : exposed);
        // (run) at a run the bot is getting away already, and forward: it turns back only when nearly dead
        const retreat = flees && clear && (outmatched || (unreachable_archer && !go_on && !running) || (bot.health < (running ? FIGHT.reflexes.retreat_health_running : skills.RETREAT_HEALTH) && now > combat.cornered_until && !go_on));
        // with a shield, a creeper is never passed by: a hit in passing only lights it, and walking on leaves the
        // blast at the bot's back. without a shield, a close or lit creeper is also stopped for so the bot backs off
        const off_hand = bot.inventory.slots[45];
        const has_shield = !!off_hand && off_hand.name.includes('shield');
        // (run) at a run a creeper is left behind: its fuse goes out when the bot is seven blocks off, and a sprint is faster than it walks
        const creeper = !running && !!near_creeper && (has_shield || bot.entity.position.distanceTo(near_creeper.position) < 5 || (near_creeper.metadata?.[16] ?? -1) > 0);
        // a bot that is busy and getting somewhere keeps going for walkers, hitting in passing;
        // but under active arrow fire or near a creeper it responds immediately before dropping to critical health
        if (!creeper && (!under_fire || go_on || (running && !rush_now)) && !retreat && !stand && !agent.isIdle() && (go_on || running || moving || !hurt || now - combat.action_since < 2000)) {
            if (enemy.name !== 'creeper' && now - combat.strike_at >= 600 && bot.entity.position.distanceTo(enemy.position) < 3.2) {
                combat.strike_at = now;
                await strike(bot, enemy);
            }
            return null;
        }
        if (retreat) {
            // fighting on at low health is how most deaths happen, so get away and recover instead
            // the reason said is the one it is: a healthy bot that could not get to a blaze said it was too hurt
            const why = outmatched ? `Nothing to fight a ${enemy.name} with, getting away!`
                : enemy === far_shooter ? `A ${enemy.name} is shooting at me from far off, getting out of its sight!`
                : bot.health < skills.RETREAT_HEALTH ? `Too hurt to fight, getting away from the ${enemy.name}!`
                : `No way to get to the ${enemy.name} that is shooting at me, getting out of its sight!`;
            return { owner: 'self_preservation', message: why, run: async () => {
                const escaped = await skills.avoidEnemies(agent.bot, enemy === far_shooter ? 44 : 24, outmatched && agent.isIdle() ? 30 : 15);
                // with nowhere to run, fighting is all that is left. not for a bot with nothing to fight with:
                // it goes on keeping out of sight and out of reach
                if (!escaped && !outmatched && !unreachable_archer) combat.cornered_until = Date.now() + 30000;
            } };
        }
        if (!goes) {
            // (z1) the bot does not go to its enemies. A creeper about to blow up is got away from, and whatever
            // else has come within reach is hit from where the bot stands
            const distance = bot.entity.position.distanceTo(enemy.position);
            if (creeper && flees && !has_shield && (distance < 5 || (near_creeper.metadata?.[16] ?? -1) > 0))
                return { owner: 'self_preservation', message: 'A creeper! Getting away from it.', run: async () => {
                    await skills.avoidEnemies(agent.bot, 12, 8);
                } };
            if (enemy.name !== 'creeper' && distance < 3.4 && now - combat.strike_at >= 600) {
                combat.strike_at = now;
                await strike(bot, enemy);
            }
            return null;
        }
        if (clear || creeper) {
            const cornered = Date.now() <= combat.cornered_until;
            return { owner: 'aggression', message: `Fighting ${enemy.name}!`, run: async () => {
                try { await skills.equipBestWeapon(agent.bot, enemy); } catch (err) { /* defendSelf takes it again */ }
                // (y2e) as far as the one there is a way to, and no further: the next is looked at when this is done
                await skills.defendSelf(agent.bot, Math.max(8, Math.min(seek, Math.ceil(bot.entity.position.distanceTo(enemy.position)) + 1)), cornered ? 0 : skills.RETREAT_HEALTH);
                combat.action = null; // whatever runs next is new, even the same action given again
            } };
        }
        return null;
    },
};

/** For the update of a mode that has a part in combat: does what was decided if it is this mode's to do. True when it was. */
export async function actOnCombat(mode, agent) {
    const plan = await combat.claim(mode, agent);
    if (!plan) return false;
    if (plan.message) say(agent, plan.message);
    execute(mode, agent, plan.run);
    return true;
}

// (y1a) the actions that are a walk to somewhere
export const TRAVEL = ['action:goTo', 'action:moveAway', 'action:goToSurface'];

/**
 * (red) The players the bot stands up for: the one it follows, leads or is going to, and those named in
 * settings.friends or settings.only_chat_with. With neither list set, any player. Null for any.
 */
export function friendNames(agent) {
    const bot = agent.bot;
    const listed = [...(settings.friends ?? []), ...(settings.only_chat_with ?? [])].filter(name => typeof name === 'string');
    if (listed.length === 0) return null;
    const names = new Set(listed);
    if (bot.escorting && bot.escorting.until > Date.now()) names.add(bot.escorting.name);
    if (bot.lead_walk?.player) names.add(bot.lead_walk.player);
    return names;
}

/**
 * (red) A hostile mob within `range` that is attacking a friend (friendNames) within `range` of the bot, as
 * { mob, player }, or null. Attacking: it hurt the player in the last six seconds (the server tells every client
 * near of a blow and its source), or it is charging within three blocks of the player and nearer them than the
 * bot. The bot walked on past a zombie that was hitting the player it was with (2026-12-22): it only ever knew
 * what was after itself. Not a creeper (a hit only lights it), not a neutral mob unless it has gone for the bot
 * (a hit brings the rest of them), not one in the air or with no short walk to it, not when the bot is too hurt
 * to fight or has nothing to fight with but its fists and the mob shoots.
 */
export async function friendUnderAttack(agent, range = 16, easyPath = world.isEasyPath) {
    const bot = agent.bot;
    if (!bot.entity || bot.health < skills.RETREAT_HEALTH + 2) return null;
    const armed = skills.hasMeleeWeapon(bot);
    if (!armed && bot.health < 14) return null;
    const me = bot.entity.position;
    const names = friendNames(agent);
    const isFriend = (player) => !!player && player !== bot.entity && player.type === 'player' && !!player.username
        && player.username !== bot.username && (!names || names.has(player.username)) && player.position.distanceTo(me) <= range;
    const players = Object.values(bot.players ?? {}).map(p => p.entity).filter(isFriend);
    if (players.length === 0) return null;
    let best = null, best_distance = Infinity;
    for (const mob of Object.values(bot.entities)) {
        if (!mob || mob === bot.entity || mob.type === 'player' || mob.isValid === false || mob.name === 'creeper') continue;
        const distance = mob.position.distanceTo(me);
        if (distance > range || distance >= best_distance || !mc.isHostile(mob)) continue;
        const struck = mc.attackerOf(mob);
        let victim = struck ? players.find(p => p.username === struck) : null;
        if (!victim && (Number(mob.metadata?.[15] ?? 0) & 4) !== 0) // charging: the aggressive flag
            victim = players.find(p => p.position.distanceTo(mob.position) < 3 && p.position.distanceTo(mob.position) < distance);
        if (!victim) continue;
        if (mc.isNeutral(mob) && !mc.isFoe(mob)) continue;
        if (['piglin', 'iron_golem', 'snow_golem'].includes(mob.name) && !mc.isFoe(mob)) continue;
        if (!armed && skills.isRangedMob(mob)) continue;
        if (skills.aloft(bot, mob) || skills.inMidAir(bot, mob)) continue;
        best = { mob, player: victim.username };
        best_distance = distance;
    }
    if (!best) return null;
    if (!await easyPath(bot, best.mob, skills.isRangedMob(best.mob) ? 3 : 1)) return null;
    return best;
}

/**
 * One hit on a mob within reach, with the best weapon carried, without turning or stopping what the bot is doing.
 * (red) Whoever watches sees it face the mob for the swing, and the model reads of the hit in its behaviors log.
 */
async function strike(bot, entity) {
    // (red) never a neutral mob that has not gone for the bot: a hit in passing on an enderman turned it on the bot
    if (!mc.isFoe(entity) && !(entity?.name === 'slime' || entity?.name === 'magma_cube')) return;
    try {
        // the hand is left alone while the pathfinder digs or builds with it (a walk's dig, not a fight); otherwise
        // the best weapon is taken (skills.bestWeapon: a sword before an axe, by material and enchantments)
        if (!bot.targetDigBlock && !bot.pathfinder.isBuilding()) await skills.equipBestWeapon(bot, entity);
        faceForHit(bot, entity);
        bot.attack(entity);
        noteHit(bot, entity);
    } catch (err) { /* the mob died or the hand was busy: there will be another chance */ }
}
