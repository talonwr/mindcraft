// (arena, lab replay) RED's side of a fight timeline: only when RED_TIMELINE_LOG names a file (tests/arena/run.js
// --timeline sets it); otherwise this module is never loaded. It READS the bot and the fight code's flags and writes
// JSON lines; it changes nothing the bot does (the two wraps below only note which hand is in use, then call through).
//
// Every 0.5 s of game time a sample:  {k:'s', age, t, p:[x,y,z], yaw, pitch, hp, food, held, off, do:[...], tgt, mobs:[[name, id, x, y, z, hp, dist]]}
// and, as they happen, events:        {k:'e', age, t, ev, ...}  hit_taken, hit, golem_hit, companion_hit, kill, death,
//                                     death_msg, block, shield_broken, tactic, action, flag, log, shot, near
// age: the server's world age in ticks (interpolated): the clock the arena runner (another process) lines them up on.
// Outside src/agent/fight on purpose: it is no part of the fight code (codeHash) and no batch can turn it on.
import { appendFileSync } from 'fs';

const FILE = process.env.RED_TIMELINE_LOG;
const RANGE = 24; // mobs / the companion listed within this of RED
const PROJECTILES = new Set(['arrow', 'spectral_arrow', 'trident', 'fireball', 'small_fireball', 'wither_skull', 'dragon_fireball', 'shulker_bullet', 'llama_spit']);
const r1 = (v) => Math.round(v * 10) / 10;
const deg = (rad) => Math.round(rad * 180 / Math.PI);

export function installTimeline(bot, agent) {
    if (!FILE || !bot) return;
    let age = null; // {age, at}: the last update_time, and when (this process's game clock)
    bot._client.on('update_time', (p) => { const a = Number(p.age ?? p.worldAge); if (Number.isFinite(a)) age = { age: a, at: Date.now() }; });
    const ageNow = () => age ? Math.round(age.age + (Date.now() - age.at) / 50) : null;
    const write = (o) => { try { appendFileSync(FILE, JSON.stringify({ age: ageNow(), t: Date.now(), ...o }) + '\n'); } catch { /* not the fight's concern */ } };
    const ev = (name, o = {}) => write({ k: 'e', ev: name, ...o });
    const me = () => bot.entity;
    const isRed = (e) => !!e && e === bot.entity;
    const who = (e) => !e ? null : isRed(e) ? 'red' : e.username ? (/^TalonSim/.test(e.username) ? 'companion' : e.username) : `${e.name}#${e.id}`;
    const near = (e, d = RANGE) => !!e?.position && !!me()?.position && e.position.distanceTo(me().position) <= d;
    const hpOf = (e) => { const h = e?.metadata?.[9]; return typeof h === 'number' ? r1(h) : null; };

    // which hand is in use: noted, then the call goes through as before
    let using = null; // 'off' (the shield), 'main' (a bow, a block, food), 'eat'
    const act = bot.activateItem, deact = bot.deactivateItem, consume = bot.consume;
    bot.activateItem = function (offHand = false, ...a) { using = offHand ? 'off' : 'main'; return act.call(this, offHand, ...a); };
    bot.deactivateItem = function (...a) { using = null; return deact.apply(this, a); };
    bot.consume = async function (...a) { using = 'eat'; try { return await consume.apply(this, a); } finally { using = null; } };

    // ---- hits: the damage_event says who, the health that follows says how much
    const lastHp = new Map(); // entity id -> health last seen
    const lastHitBy = new Map(); // entity id -> {by, at}
    const pending = new Map(); // entity id -> [event lines waiting for their damage], oldest first
    // a drop in health is the oldest waiting hit's damage; a hit with no drop within 300 ms was stopped (shield, armour, i-frames)
    const settle = (id, dmg) => { const q = pending.get(id); if (!q?.length) return; const l = q.shift(); l.dmg = dmg; write(l); if (!q.length) pending.delete(id); };
    bot._client.on('damage_event', (p) => {
        const e = bot.entities[p.entityId]; if (!e || !near(e, 32)) return;
        const cause = p.sourceCauseId > 0 ? bot.entities[p.sourceCauseId - 1] : null;
        const direct = p.sourceDirectId > 0 ? bot.entities[p.sourceDirectId - 1] : null;
        const by = who(cause) ?? who(direct) ?? `type#${p.sourceTypeId}`;
        const via = direct && direct !== cause ? direct.name : undefined;
        lastHitBy.set(e.id, { by, at: Date.now() });
        let line;
        if (isRed(e)) line = { k: 'e', ev: 'hit_taken', by, via, hp_before: r1(bot.health) };
        else if (by === 'red' && e.name === 'iron_golem') line = { k: 'e', ev: 'golem_hit', on: who(e) };
        else if (e.username && /^TalonSim/.test(e.username)) line = { k: 'e', ev: 'companion_hit', by, via };
        else if (by === 'red') line = { k: 'e', ev: 'hit', on: who(e), hp_before: hpOf(e) };
        else if (e.name === 'iron_golem' || (cause && cause.username && /^TalonSim/.test(cause.username))) line = { k: 'e', ev: 'hit', by, on: who(e), hp_before: hpOf(e) };
        else return;
        line.age = ageNow(); line.t = Date.now();
        const id = isRed(e) ? 'red' : e.id;
        if (!pending.has(id)) pending.set(id, []);
        pending.get(id).push(line);
        setTimeout(() => { const q = pending.get(id); if (q?.includes(line)) { q.splice(q.indexOf(line), 1); line.dmg = 0; write(line); if (!q.length) pending.delete(id); } }, 300);
    });
    let redHp = null;
    bot.on('health', () => {
        const h = bot.health;
        if (redHp !== null && h < redHp) settle('red', r1(redHp - h));
        redHp = h;
    });
    bot.on('entityUpdate', (e) => {
        const h = hpOf(e); if (h === null) return;
        const was = lastHp.get(e.id); lastHp.set(e.id, h);
        if (was !== undefined && h < was) settle(e.id, r1(was - h));
    });
    bot.on('entityDead', (e) => {
        if (!e || isRed(e) || !near(e, 32)) return;
        const h = lastHitBy.get(e.id);
        ev('kill', { who: who(e), by: h && Date.now() - h.at < 3000 ? h.by : null });
    });
    bot.on('death', () => { const h = lastHitBy.get(bot.entity?.id); ev('death', { by: h?.by ?? null, at: me()?.position ? [r1(me().position.x), r1(me().position.y), r1(me().position.z)] : null }); });
    bot.on('messagestr', (text) => { if (text.startsWith(bot.username + ' ') && !/joined|left the game|advancement|challenge|goal/.test(text)) ev('death_msg', { text: text.slice(0, 120) }); });
    // the shield: entity status 29 = a blow stopped by it, 30 = it was knocked out (an axe)
    bot._client.on('entity_status', (p) => {
        if (p.entityId !== bot.entity?.id) return;
        if (p.entityStatus === 29) ev('block', { by: lastHitBy.get(bot.entity.id)?.by ?? null });
        else if (p.entityStatus === 30) ev('shield_broken');
    });
    // projectiles: each one once, when it is shot near RED, and when it comes within 4 blocks of him
    const flying = new Map();
    bot.on('entitySpawn', (e) => { if (e && PROJECTILES.has(e.name) && near(e)) { flying.set(e.id, false); if (e.name !== 'arrow') ev('shot', { what: e.name, d: r1(e.position.distanceTo(me().position)) }); } });
    bot.on('entityMoved', (e) => { if (!flying.has(e.id) || flying.get(e.id)) return; if (near(e, 4)) { flying.set(e.id, true); ev('near', { what: e.name }); } });
    bot.on('entityGone', (e) => { if (e) flying.delete(e.id); });

    // ---- what he is doing: sampled every 0.5 s; the changes (tactic said, action, flags, log lines) as they come
    const doing = () => {
        const d = [], now = Date.now();
        let tgt = null, tat = 0;
        for (const [id, at] of bot._hit_at ?? []) if (at > tat && now - at < 800) { tat = at; tgt = bot.entities[id]; }
        if (tgt) d.push(`attack:${who(tgt)}`);
        const held = bot.heldItem?.name ?? '';
        if (using === 'off') d.push('block');
        if (using === 'eat' || (using === 'main' && /apple|bread|beef|pork|chicken|mutton|potato|carrot|stew|cod|salmon|cookie|melon|berries/.test(held))) d.push('eat');
        else if (using === 'main' && /bow/.test(held)) d.push('bow');
        if (bot.getControlState?.('sprint')) d.push('sprint');
        if (me() && !me().onGround) d.push(me().velocity?.y > 0 ? 'jump' : 'fall');
        if (bot.towering) d.push('pillar');
        if (bot._ring_door) d.push('wall_in');
        if (bot.in_duel) d.push('corner');
        if (bot.shielding_creeper) d.push('creeper_stand');
        if (agent?.actions?.currentActionLabel === 'mode:self_preservation') d.push('retreat');
        return d;
    };
    const FLAGS = { pillar: () => !!bot.towering, wall_in: () => !!bot._ring_door, corner: () => !!bot.in_duel };
    const was = { say: bot._last_say, action: agent?.actions?.currentActionLabel ?? '', output: bot.output ?? '', flags: {} };
    let n = 0;
    setInterval(() => {
        try {
            const e = me(); if (!e?.position) return;
            if (bot._last_say !== was.say) { was.say = bot._last_say; if (was.say) ev('tactic', { say: String(was.say).slice(0, 120) }); }
            const action = agent?.actions?.currentActionLabel ?? '';
            if (action !== was.action) { was.action = action; ev('action', { label: action || 'idle' }); }
            for (const [f, get] of Object.entries(FLAGS)) { const v = get(); if (v !== !!was.flags[f]) { was.flags[f] = v; ev('flag', { flag: f, on: v }); } }
            const out = typeof bot.output === 'string' ? bot.output : '';
            if (out !== was.output) {
                const added = out.startsWith(was.output) ? out.slice(was.output.length) : out;
                was.output = out;
                for (const l of added.split('\n').map(s => s.trim()).filter(Boolean).slice(-3)) ev('log', { text: l.slice(0, 120) });
            }
            if (n++ % 2) return; // the sample: every other check, 0.5 s of game time
            const mobs = [];
            for (const id in bot.entities) {
                const m = bot.entities[id];
                if (m === e || !m.position || !(m.type === 'hostile' || m.type === 'mob' || m.username)) continue;
                if (m.username && !/^TalonSim/.test(m.username)) continue; // the camera and other watchers
                const d = m.position.distanceTo(e.position); if (d > RANGE) continue;
                mobs.push([m.username ? 'companion' : m.name, m.id, r1(m.position.x), r1(m.position.y), r1(m.position.z), hpOf(m), r1(d)]);
            }
            mobs.sort((a, b) => a[6] - b[6]);
            write({ k: 's', p: [r1(e.position.x), r1(e.position.y), r1(e.position.z)], yaw: deg(e.yaw), pitch: deg(e.pitch), hp: r1(bot.health), food: bot.food,
                held: bot.heldItem?.name ?? null, off: bot.inventory?.slots?.[45]?.name ?? null, do: doing(), mobs });
        } catch { /* a sample missed */ }
    }, 250);
}
