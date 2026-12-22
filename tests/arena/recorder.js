// Records the viewer page (observer.js) in a headless Chromium (playwright-core, installed outside the repo, see
// README.md), with a title and live numbers laid over it, and turns the recording into an MP4 with ffmpeg.

import { createRequire } from 'module';
import { mkdirSync, readdirSync, rmSync, renameSync } from 'fs';
import { spawnSync } from 'child_process';
import path from 'path';
import { CONFIG } from './config.js';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
// (lab replay) the recording runs on the real clock: under a time scale (timescale.mjs) Date.now is the game's
const realNow = () => (globalThis.__redClock?.realNow ?? Date.now)();
export const SIZE = { width: 1280, height: 720 };

export class Recorder {
    async start(work_dir) {
        process.env.PLAYWRIGHT_BROWSERS_PATH = CONFIG.browsers_dir;
        const require = createRequire(path.join(CONFIG.tools_dir, 'package.json'));
        const { chromium } = require('playwright-core');
        this.dir = path.join(work_dir, 'raw');
        mkdirSync(this.dir, { recursive: true });
        this.browser = await chromium.launch({ headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--enable-webgl'] });
        this.context = await this.browser.newContext({ viewport: SIZE, recordVideo: { dir: this.dir, size: SIZE } });
        this.page = await this.context.newPage();
        this.opened_at = realNow();
        await this.page.goto(`http://127.0.0.1:${CONFIG.viewer_port}/`);
        await this.page.waitForSelector('canvas', { timeout: 20000 });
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
        await this.context.close();
        const raw = await video.path();
        await this.browser.close();
        return raw;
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
