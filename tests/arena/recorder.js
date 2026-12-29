// Records the viewer page (observer.js) in a headless Chromium (playwright-core, installed outside the repo, see
// README.md), with a title and live numbers laid over it, and turns the recording into an MP4 with ffmpeg.

import { createRequire } from 'module';
import { mkdirSync, readdirSync, rmSync, renameSync } from 'fs';
import { spawnSync, spawn } from 'child_process';
import { fileURLToPath } from 'url';
import path from 'path';
import { CONFIG } from './config.js';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
// (lab replay) the recording runs on the real clock: under a time scale (timescale.mjs) Date.now is the game's
const realNow = () => (globalThis.__redClock?.realNow ?? Date.now)();
export const SIZE = { width: 1280, height: 720 };

/** The recording itself, in this process (its clocks must be real: playwright times the video's frames). */
export class PageRecorder {
    async start(work_dir, { viewer_port = CONFIG.viewer_port, browsers_dir = CONFIG.browsers_dir, tools_dir = CONFIG.tools_dir } = {}) {
        process.env.PLAYWRIGHT_BROWSERS_PATH = browsers_dir;
        const require = createRequire(path.join(tools_dir, 'package.json'));
        const { chromium } = require('playwright-core');
        this.dir = path.join(work_dir, 'raw');
        mkdirSync(this.dir, { recursive: true });
        this.browser = await chromium.launch({ headless: true, args: [process.platform === 'darwin' ? '--use-angle=metal' : '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] }); // (fighen-vm has no GPU: WebGL in software)
        this.context = await this.browser.newContext({ viewport: SIZE, recordVideo: { dir: this.dir, size: SIZE } });
        this.page = await this.context.newPage();
        this.opened_at = realNow();
        await this.page.goto(`http://127.0.0.1:${viewer_port}/`);
        await this.page.waitForSelector('canvas', { timeout: 20000 });
        if (process.platform !== 'darwin') await sleep(8000); // (fighen-vm) drawn in software, the world takes seconds to appear: before the fight, not during it
        await this.page.evaluate(() => {
            const box = document.createElement('div');
            box.id = 'arena-overlay';
            box.style.cssText = 'position:fixed;left:0;top:0;right:0;padding:14px 22px;font:600 26px/1.3 Helvetica,Arial,sans-serif;color:#fff;' +
                'text-shadow:0 2px 4px #000;background:linear-gradient(#000a,#0000);pointer-events:none;white-space:pre';
            document.body.appendChild(box);
            const stats = document.createElement('div');
            stats.id = 'arena-stats';
            stats.style.cssText = 'position:fixed;left:0;bottom:0;right:0;padding:12px 22px;font:600 24px/1.3 Menlo,monospace;color:#fff;' +
                'text-shadow:0 2px 4px #000;background:linear-gradient(#0000,#000a);pointer-events:none;white-space:pre';
            document.body.appendChild(stats);
        });
    }

    /** Milliseconds since the recording began (real time): where in the raw video something happened. */
    now() {
        return realNow() - this.opened_at;
    }

    async title(text) {
        await this.page.evaluate((t) => { document.getElementById('arena-overlay').textContent = t; }, text).catch(() => {});
    }

    async stats(text) {
        await this.page.evaluate((t) => { document.getElementById('arena-stats').textContent = t; }, text).catch(() => {});
    }

    /** Ends the recording and returns the raw .webm. */
    async stop() {
        await sleep(500);
        const video = this.page.video();
        const closing_at = this.now();
        await this.context.close();
        const raw = await video.path();
        await this.browser.close();
        // (lab replay) the video's first frame comes some time after now()'s zero: its end is the close, so the
        // lead = our length - its length. Raw video time = now() - lead_ms (0 when the length is not known)
        const probe = spawnSync(CONFIG.ffmpeg.replace(/ffmpeg$/, 'ffprobe'), ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', raw], { encoding: 'utf8' });
        const d = Number((probe.stdout ?? '').trim());
        this.lead_ms = Number.isFinite(d) && d > 0 ? Math.max(0, Math.round(closing_at - d * 1000)) : 0;
        return raw;
    }
}

/**
 * (lab replay) Under a time scale (timescale.mjs) this process's timers and clocks run at the game's pace, and
 * playwright's video came out a few frames long: the recording then runs in a child process on the real clock
 * (recorder-child.mjs), driven over its stdin. At 1x it is PageRecorder here, as it always was.
 */
export class Recorder {
    async start(work_dir) {
        if (!((globalThis.__redClock?.scale ?? 1) > 1)) { this.local = new PageRecorder(); return this.local.start(work_dir); }
        const env = { ...process.env, NODE_OPTIONS: (process.env.NODE_OPTIONS ?? '').replace(/--import\s+\S*timescale\.mjs/g, '').trim() };
        delete env.RED_TIME_SCALE; delete env.RED_TIME_EPOCH;
        const opts = { viewer_port: CONFIG.viewer_port, browsers_dir: CONFIG.browsers_dir, tools_dir: CONFIG.tools_dir };
        this.child = spawn(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'recorder-child.mjs'), work_dir, JSON.stringify(opts)], { env, stdio: ['pipe', 'pipe', 'inherit'] });
        this.waiting = new Map(); this.n = 0; let buf = '';
        this.child.stdout.on('data', (d) => {
            buf += d; let i;
            while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); let m; try { m = JSON.parse(l); } catch { continue; } const w = this.waiting.get(m.n); if (w) { this.waiting.delete(m.n); m.error ? w.reject(new Error(m.error)) : w.resolve(m); } }
        });
        this.child.on('exit', () => { for (const w of this.waiting.values()) w.reject(new Error('recorder child exited')); this.waiting.clear(); });
        const r = await this.ask('start', null, 60000);
        this.opened_at = r.opened_at; // the real wall clock, the same on both sides
    }

    ask(cmd, arg = null, timeout = 30000) {
        return new Promise((resolve, reject) => {
            const n = ++this.n; this.waiting.set(n, { resolve, reject });
            const real = globalThis.__redClock?.realSleep ?? ((ms) => new Promise(r => setTimeout(r, ms)));
            real(timeout).then(() => { if (this.waiting.delete(n)) reject(new Error(`recorder ${cmd}: no reply`)); });
            this.child.stdin.write(JSON.stringify({ n, cmd, arg }) + '\n');
        });
    }

    now() { return this.local ? this.local.now() : realNow() - this.opened_at; }
    async title(text) { if (this.local) return this.local.title(text); await this.ask('title', text).catch(() => {}); }
    async stats(text) { if (this.local) return this.local.stats(text); await this.ask('stats', text).catch(() => {}); }
    async stop() {
        if (this.local) { const raw = await this.local.stop(); this.lead_ms = this.local.lead_ms; return raw; }
        const r = await this.ask('stop', null, 60000);
        this.child.stdin.end();
        this.lead_ms = r.lead_ms ?? 0;
        return r.raw;
    }
}

/**
 * Cuts the raw recording to the fight and makes an MP4 under a minute: from `from_ms` for `length_ms`, sped up
 * when the fight was longer than `max_s` seconds. Returns { file, speed }.
 */
export function toMp4(raw, out_file, from_ms, length_ms, max_s = 58) {
    mkdirSync(path.dirname(out_file), { recursive: true });
    const length_s = length_ms / 1000;
    const speed = length_s > max_s ? Math.ceil((length_s / max_s) * 4) / 4 : 1; // in quarters: 1.25x, 1.5x...
    const filters = speed > 1 ? [`setpts=PTS/${speed}`] : [];
    filters.push('fps=30', 'format=yuv420p');
    const args = ['-y', '-loglevel', 'error', '-ss', (from_ms / 1000).toFixed(2), '-t', length_s.toFixed(2), '-i', raw,
        '-vf', filters.join(','), '-c:v', 'libx264', '-preset', 'medium', '-crf', '22', '-movflags', '+faststart', '-an', out_file];
    const done = spawnSync(CONFIG.ffmpeg, args, { encoding: 'utf8' });
    if (done.status !== 0) throw new Error(`ffmpeg failed: ${done.stderr}`);
    return { file: out_file, speed };
}
