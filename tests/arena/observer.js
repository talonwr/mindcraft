// ArenaCam: a second player in spectator mode, invisible to the mobs, that watches every fight. It
//  - counts who hit whom from the server's damage_event packets: every hit RED takes (and from what), every hit
//    he lands, and above all every hit on the iron golem that came from RED (must stay 0);
//  - reads death messages, for the cause of a death;
//  - and, when recording, serves prismarine-viewer's page with a camera of its own that circles RED from above.

import mineflayer from 'mineflayer';
import { createRequire } from 'module';
import http from 'http';
import { CONFIG } from './config.js';

const require = createRequire(import.meta.url);
const VIEW_VERSION = process.env.ARENA_VIEW_VERSION ?? '1.21.1';
const ARENA_LOW = -64, ARENA_HIGH = -36; // the part of each column the viewer is sent
// The viewer draws no blocks below y 0, and the flat world's ground is at -61: everything it is sent is raised by this
const LIFT = 72;
const HIDDEN = ['item', 'experience_orb'];
// The viewer's own zombie, husk and pillager models draw a head alone (their bodies hang from a hidden bone), so
// they are drawn with the nearest model that works: a zombie as a drowned (a zombie's shape, in teal), a pillager
// as a vindicator. Babies are drawn full size: the viewer does not scale models
const SHOWN_AS = { zombie: 'drowned', husk: 'drowned', zombie_villager: 'drowned', pillager: 'vindicator', witch: 'evoker' };

/** Rewrites block states and chunk columns of one version as another's, for the viewer. */
function translator(from, to) {
    const From = require('prismarine-block')(from), To = require('prismarine-block')(to);
    const Chunk = require('prismarine-chunk')(to);
    const { Vec3 } = require('vec3');
    const fallback = To.fromProperties('stone', {}, 0).stateId;
    const map = new Map();
    const state = (id) => {
        if (map.has(id)) return map.get(id);
        let out = fallback;
        try {
            const block = From.fromStateId(id, 0);
            out = block.name === 'air' ? 0 : To.fromProperties(block.name, block.getProperties(), 0).stateId;
            if (out === undefined || out === null || Number.isNaN(out)) out = fallback;
        } catch { /* a block the viewer does not know */ }
        map.set(id, out);
        return out;
    };
    const column = (col) => {
        const out = new Chunk({ minY: -64, worldHeight: 384 });
        const p = new Vec3(0, 0, 0);
        for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) for (let y = ARENA_LOW; y <= ARENA_HIGH; y++) {
            p.set(x, y, z);
            const id = col.getBlockStateId(p);
            if (!id) continue;
            const q = new Vec3(x, y + LIFT, z);
            out.setBlockStateId(q, state(id));
        }
        return out;
    };
    return { state, column };
}
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

export class Observer {
    constructor() {
        this.stats = null;
    }

    async start() {
        this.bot = mineflayer.createBot({ host: CONFIG.host, port: CONFIG.port, username: CONFIG.cam_name, auth: 'offline', viewDistance: 'short' });
        await new Promise((resolve, reject) => {
            this.bot.once('spawn', resolve);
            this.bot.once('error', reject);
            this.bot.once('kicked', (reason) => reject(new Error(`ArenaCam kicked: ${JSON.stringify(reason)}`)));
        });
        this.bot.physicsEnabled = false; // it hangs where it is put
        this.bot.on('error', () => {});
        this.bot._client.on('damage_event', (packet) => this.onDamage(packet));
        this.bot.on('messagestr', (text) => {
            if (!this.stats) return;
            if (text.startsWith(CONFIG.bot_name + ' ') && !text.startsWith(`${CONFIG.bot_name} joined`) && !text.startsWith(`${CONFIG.bot_name} left`))
                this.stats.death_messages.push(text);
        });
    }

    red() {
        return Object.values(this.bot.entities).find(e => e.username === CONFIG.bot_name) ?? null;
    }

    /** Starts counting for a fight. */
    begin() {
        this.stats = { golem_hits: 0, hits_taken: 0, hits_taken_by: {}, hits_landed: 0, hits_landed_on: {}, death_messages: [] };
    }

    end() {
        const stats = this.stats;
        this.stats = null;
        return stats;
    }

    onDamage(packet) {
        const s = this.stats;
        if (!s) return;
        const entity = this.bot.entities[packet.entityId];
        const cause = packet.sourceCauseId > 0 ? this.bot.entities[packet.sourceCauseId - 1] : null;
        const direct = packet.sourceDirectId > 0 ? this.bot.entities[packet.sourceDirectId - 1] : null;
        if (!entity) return;
        const red = (e) => e?.username === CONFIG.bot_name;
        if (red(cause) || red(direct)) {
            s.hits_landed++;
            s.hits_landed_on[entity.name] = (s.hits_landed_on[entity.name] ?? 0) + 1;
            if (entity.name === 'iron_golem') s.golem_hits++;
        }
        if (red(entity)) {
            s.hits_taken++;
            const by = cause?.name ?? direct?.name ?? `type#${packet.sourceTypeId}`;
            s.hits_taken_by[by] = (s.hits_taken_by[by] ?? 0) + 1;
        }
    }

    // ---- the camera, for recording -------------------------------------------------------------------------

    /** Serves the viewer page on CONFIG.viewer_port, with the camera driven from here (see moveCamera). */
    async startViewer() {
        const express = require('express');
        const { setupRoutes } = require('prismarine-viewer/lib/common');
        const { WorldView } = require('prismarine-viewer/viewer');
        const app = express();
        this.http = http.createServer(app);
        const sio = require('socket.io')(this.http, { path: '/socket.io' });
        setupRoutes(app, '');
        this.sockets = [];
        // The viewer's page knows block states up to 1.21.4. Chunks of this server's version are rewritten to
        // 1.21.4 block by block (by name and properties), only the bottom of the flat world, where the arena is
        const translate = translator(this.bot.version, VIEW_VERSION);
        const world = { getColumnAt: async (pos) => {
            const column = await this.bot.world.getColumnAt(pos);
            return column ? translate.column(column) : null;
        } };
        sio.on('connection', (socket) => {
            socket.emit('version', VIEW_VERSION);
            const emitter = {
                emit: (event, data) => {
                    if (event === 'blockUpdate') data = { pos: data.pos.offset(0, LIFT, 0), stateId: translate.state(data.stateId) };
                    else if (event === 'entity' && HIDDEN.includes(data.name)) return; // no model for these: drawn as magenta boxes
                    else if (event === 'entity') data = { ...data, ...(data.pos && { pos: data.pos.offset(0, LIFT, 0) }), ...(SHOWN_AS[data.name] && { name: SHOWN_AS[data.name] }) };
                    socket.emit(event, data);
                },
                on: (...args) => socket.on(...args),
            };
            const view = new WorldView(world, 4, this.bot.entity.position, emitter);
            view.init(this.bot.entity.position);
            view.listenToBot(this.bot);
            const entry = { socket, view };
            this.sockets.push(entry);
            socket.on('disconnect', () => {
                view.removeListenersFromBot(this.bot);
                this.sockets.splice(this.sockets.indexOf(entry), 1);
            });
        });
        await new Promise(resolve => this.http.listen(CONFIG.viewer_port, '127.0.0.1', resolve));
        this.cam = null;
    }

    /**
     * Puts the camera a little behind and above RED, circling slowly round him, looking at him. Called about
     * 15 times a second while recording. focus: where to look when RED is not seen (the arena's centre).
     */
    moveCamera(focus, t) {
        const red = this.red();
        const target = red ? red.position.offset(0, 1, 0) : focus;
        if (!this.cam) this.cam = { x: target.x, y: target.y, z: target.z };
        const k = 0.12; // smoothing: the camera follows, it does not jerk with every step
        this.cam.x += (target.x - this.cam.x) * k;
        this.cam.y += (target.y - this.cam.y) * k;
        this.cam.z += (target.z - this.cam.z) * k;
        const angle = t * 0.12; // radians a second
        const dist = 13, height = 9;
        const pos = { x: this.cam.x + dist * Math.sin(angle), y: this.cam.y + height - 1.62 + LIFT, z: this.cam.z + dist * Math.cos(angle) };
        const dx = this.cam.x - pos.x, dy = this.cam.y + LIFT - (pos.y + 1.62), dz = this.cam.z - pos.z;
        const yaw = Math.atan2(-dx, -dz);
        const pitch = Math.atan2(dy, Math.hypot(dx, dz));
        for (const { socket } of this.sockets) socket.emit('position', { pos, yaw, pitch });
    }

    stopViewer() {
        for (const { socket } of this.sockets ?? []) socket.disconnect();
        this.http?.close();
        this.http = null;
    }

    async stop() {
        this.stopViewer();
        try { this.bot?.quit(); } catch { /* gone */ }
        await sleep(300);
    }
}
