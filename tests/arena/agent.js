// Starts RED's body (this checkout's main.js) with no language model: the scripted mock model, and the modes of
// the live RED (mindcraft-run/red.json on the Mini, copied into red_modes.json). Nothing is ever commanded
// during a fight, so what is measured is the fighting code: modes.js, combat.js, reflexes.js and skills.js.

import { spawn } from 'child_process';
import { io } from 'socket.io-client';
import { mkdirSync, writeFileSync, openSync, closeSync, readFileSync } from 'fs';
import path from 'path';
import { CONFIG, here, repo_root } from './config.js';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
export const RED_MODES = JSON.parse(readFileSync(path.join(here, 'red_modes.json'), 'utf8')).modes;

export class Agent {
    constructor(out_dir, { name = CONFIG.bot_name, modes = RED_MODES } = {}) {
        this.name = name;
        this.modes = modes;
        this.out_dir = out_dir;
        this.status = {};
        this.exited = false;
    }

    async start() {
        const profile_dir = path.join(this.out_dir, 'profiles');
        mkdirSync(profile_dir, { recursive: true });
        const profile = path.join(profile_dir, `${this.name}.json`);
        writeFileSync(profile, JSON.stringify({ name: this.name, model: { api: 'mock', params: { rules: [] } }, cooldown: 0, modes: this.modes }, null, 2));
        const settings = {
            profiles: [profile], host: CONFIG.host, port: CONFIG.port, minecraft_version: 'auto', auth: 'offline',
            mindserver_port: CONFIG.mindserver_port,
            base_profile: 'survival', load_memory: false, init_message: '', listen_cooldown: 0,
            only_chat_with: [], chat_ingame: false, narrate_behavior: false, speak: false, language: 'en',
            render_bot_view: false, allow_vision: false, allow_insecure_coding: false,
            code_timeout_mins: -1, log_all_prompts: false, blocked_actions: [], show_command_syntax: 'none',
            spawn_timeout: 120,
        };
        this.log_path = path.join(this.out_dir, 'agent.log');
        const log = openSync(this.log_path, 'w');
        // its own process group, so stop() takes the agent process main.js starts along with it
        this.process = spawn(process.execPath, ['main.js'], {
            cwd: repo_root, detached: true,
            env: { ...process.env, SETTINGS_JSON: JSON.stringify(settings) },
            stdio: ['ignore', log, log],
        });
        closeSync(log);
        writeFileSync(path.join(CONFIG.home, CONFIG.pgid_file ?? 'agent.pgid'), String(this.process.pid)); // for server.sh cleanup (one file per parallel arena)
        this.process.on('exit', () => { this.exited = true; });
        this.socket = io(`http://localhost:${CONFIG.mindserver_port}`, { reconnectionDelay: 500 });
        this.socket.on('agents-status', (agents) => { for (const a of agents) this.status[a.name] = a; });
        const deadline = Date.now() + 150000;
        while (Date.now() < deadline && !this.exited && !this.inGame()) await sleep(500);
        if (!this.inGame()) throw new Error(`${this.name} did not join. See ${this.log_path}`);
    }

    inGame() {
        return !this.exited && this.status[this.name]?.in_game === true;
    }

    async waitInGame(seconds = 60) {
        for (let i = 0; i < seconds * 2 && !this.inGame(); i++) await sleep(500);
        return this.inGame();
    }

    /** A command like the MindServer page's Commands panel. Used only between fights (stop). */
    command(name, params = {}) {
        return new Promise((resolve) => {
            if (!this.inGame()) return resolve({ error: 'not in game' });
            this.socket.emit('run-command', this.name, { name, params, from: 'arena' }, (res) => resolve(res ?? {}));
            setTimeout(() => resolve({ error: 'timeout' }), 15000);
        });
    }

    async stop() {
        this.socket?.close();
        if (!this.process || this.exited) return;
        try { process.kill(-this.process.pid, 'SIGTERM'); } catch { /* gone */ }
        await sleep(1500);
        try { process.kill(-this.process.pid, 'SIGKILL'); } catch { /* gone */ }
    }
}
