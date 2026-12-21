// Where the arena's server, tools and output are. Everything can be changed by environment variable; the defaults
// are the layout on Chris's MacBook Pro (~/builds/mc-arena), where these tests run. See README.md.

import os from 'os';
import path from 'path';
import { readFileSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';

export const here = path.dirname(fileURLToPath(import.meta.url));
export const repo_root = path.join(here, '../..');

const home = process.env.ARENA_HOME ?? path.join(os.homedir(), 'builds/mc-arena');
const server_dir = process.env.ARENA_SERVER_DIR ?? path.join(home, 'server');

function serverProperty(name, fallback) {
    const file = path.join(server_dir, 'server.properties');
    if (!existsSync(file)) return fallback;
    const line = readFileSync(file, 'utf8').split('\n').find(l => l.startsWith(name + '='));
    return line ? line.substring(name.length + 1).trim() : fallback;
}

export const CONFIG = {
    home,
    server_dir,
    host: '127.0.0.1',
    port: Number(serverProperty('server-port', 25590)),
    rcon_port: Number(serverProperty('rcon.port', 25600)),
    rcon_password: serverProperty('rcon.password', ''),
    mindserver_port: Number(process.env.ARENA_MINDSERVER_PORT ?? 8130),
    viewer_port: Number(process.env.ARENA_VIEWER_PORT ?? 3017),
    // playwright-core and its headless Chromium, outside the repo (see README.md)
    tools_dir: process.env.ARENA_TOOLS ?? path.join(home, 'tools'),
    browsers_dir: process.env.PLAYWRIGHT_BROWSERS_PATH ?? path.join(home, 'browsers'),
    ffmpeg: process.env.ARENA_FFMPEG ?? '/opt/homebrew/bin/ffmpeg',
    results_dir: process.env.ARENA_RESULTS ?? path.join(here, 'results'),
    videos_dir: process.env.ARENA_VIDEOS ?? path.join(home, 'videos'),
    bot_name: 'RED',
    cam_name: 'ArenaCam',
};

// The arena: a walled floor on the flat world, centred on (0, 0). Players stand at y -60 on a default flat world.
export const ARENA = {
    y: -60, // the y RED stands at
    half: 20, // the floor runs from -half to +half, with a wall just outside
    wall_height: 4,
    lobby: [0, -60, -40], // RED's spawn point, outside the wall: where he comes back after a death
};
