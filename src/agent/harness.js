// The agent's thinking handed to an outside harness, in place of the model loop in agent.js.
//
// With settings.harness set, nothing here asks a model anything. Everything below the model stays as it is: the
// commands, the skills behind them, the modes and the reflexes. What changes is who decides:
//
//   Out: every command is served as a tool over MCP (POST /mcp), built from the command list itself, so a command
//        added to actions.js or queries.js is a tool with no work here. A query answers at once. An action is started
//        and the call returns: one that ends within a moment gives its result there, and any other runs in the
//        background and reports as an event when it ends, so the harness is never held by a walk or a dig.
//   In:  what would have prompted the model goes to the harness as events (POST to settings.harness.url): what a
//        player said, an action that ended or was cut off, a death, a timer, a mode that took over. Each batch carries
//        the scene: stats, inventory, what is near, what is running.
//   Say: the harness speaks through the say and whisper tools, or POST /say {text, to?}.
//
// settings.harness: { url, port = 3860, token_file?, exclude?: [command names] }. The token, when there is one, is
// sent as a bearer token with events and asked for on /say. The server listens on this machine only.
import http from 'http';
import { readFileSync } from 'fs';
import settings from './settings.js';
import { getCommandSpec, getCommand, buildCommand, executeCommand, containsLegacyCommand } from './commands/index.js';
import { sendOutputToServer } from './mindserver_proxy.js';

// the harness has its own of each of these: its own goals, memory, restarts and ways to write code
const NOT_TOOLS = ['newAction', 'goal', 'endGoal', 'messageBot', 'clearChat', 'restart', 'stfu'];
const GRACE_MS = 3000;      // an action that ends within this answers in the tool call itself
const BATCH_MS = 1200;      // events this close together go to the harness as one message
const CHAT_BATCH_MS = 400;  // what a player said waits less
const CHAT_LINE = 240;      // the game cuts a chat line at 256

const TARGET_FIELDS = {
    player: { schema: { type: 'string' }, doc: '{"player": "name"} a player' },
    entity_type: { schema: { type: 'string' }, doc: '{"entity_type": "zombie"} the nearest entity of that type' },
    entity_id: { schema: { type: 'integer' }, doc: '{"entity_id": 4312} one entity, by the id the entities tool lists' },
    block_type: { schema: { type: 'string' }, doc: '{"block_type": "chest"} the nearest block of that type' },
    block_loc: { schema: { type: 'array', items: { type: 'integer' }, minItems: 3, maxItems: 3 }, doc: '{"block_loc": [x, y, z]} the block at that position' },
};

function paramSchema(param) {
    const description = (param.description ?? '').trim();
    const range = param.domain ? ' Range: ' + (param.domain[2]?.[0] ?? '[') + param.domain[0] + ', ' + param.domain[1] + (param.domain[2]?.[1] ?? ')') + '.' : '';
    switch (param.type) {
        case 'int': return { type: 'integer', description: description + range };
        case 'float': return { type: 'number', description: description + range };
        case 'boolean': return { type: 'boolean', description };
        case 'ItemCounts': return { type: 'object', additionalProperties: { type: 'integer', minimum: 1 }, description: (description + ' Item names and how many of each, like {"oak_log": 5, "cobblestone": 32}.').trim() };
        case 'Target': {
            const fields = (param.accepts ?? Object.keys(TARGET_FIELDS)).filter(field => TARGET_FIELDS[field]);
            return {
                type: 'object',
                properties: Object.fromEntries(fields.map(field => [field, TARGET_FIELDS[field].schema])),
                additionalProperties: false,
                description: (description + ' Exactly one field: ' + fields.map(field => TARGET_FIELDS[field].doc).join('; ') + '.').trim(),
            };
        }
        case 'BlockName': return { type: 'string', description: (description + ' A block name, like oak_log.').trim() };
        case 'ItemName': return { type: 'string', description: (description + ' An item name, like stone_pickaxe.').trim() };
        case 'BlockOrItemName': return { type: 'string', description: (description + ' A block or item name.').trim() };
        default: return { type: 'string', description };
    }
}

const text = (value, isError = false) => ({ content: [{ type: 'text', text: String(value) }], ...(isError && { isError: true }) });
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const seconds = (since) => Math.max(1, Math.round((Date.now() - since) / 1000));

class Harness {
    constructor(agent) {
        this.agent = agent;
        this.config = settings.harness;
        this.token = '';
        try { if (this.config.token_file) this.token = readFileSync(this.config.token_file, 'utf8').trim(); } catch (err) { console.warn('[harness] no token:', err.message); }
        this.running = new Map(); // background actions by number: {name, params, started, replaced}
        this.count = 0;
        this.events = [];
        this.flush_timer = null;
        this.posting = Promise.resolve();
        this.told_offline = 0;
    }

    /** The commands the harness gets as tools. */
    spec() {
        const excluded = [...NOT_TOOLS, ...(this.config.exclude ?? [])];
        return getCommandSpec().filter(command => !excluded.includes(command.name) && !getCommand(command.name)?.operatorOnly);
    }

    tools() {
        const tools = this.spec().map(command => ({
            name: command.name,
            description: command.description + (command.action ? ' (An action: it starts and this returns; you are told when it ends.)' : ''),
            inputSchema: {
                type: 'object',
                properties: Object.fromEntries(command.params.map(param => [param.name, paramSchema(param)])),
                required: command.params.filter(param => !param.optional).map(param => param.name),
                additionalProperties: false,
            },
        }));
        tools.push(
            { name: 'scene', description: 'Where you are and how you are, what you carry, who and what is near, and what you are doing now.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
            { name: 'say', description: 'Say something in the open game chat, which every player sees.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } },
            { name: 'whisper', description: 'Say something to one player only, which nobody else sees.', inputSchema: { type: 'object', properties: { player: { type: 'string' }, text: { type: 'string' } }, required: ['player', 'text'], additionalProperties: false } },
        );
        return tools;
    }

    async call(name, params = {}) {
        if (name === 'scene') return text(await this.scene());
        if (name === 'say' || name === 'whisper') {
            if (typeof params.text !== 'string' || !params.text.trim()) return text('Nothing to say: text is empty.', true);
            if (name === 'whisper' && !this.agent.bot.players[params.player]) return text(params.player + ' is not in the game.', true);
            await this.say(params.text, name === 'whisper' ? params.player : null);
            return text(name === 'say' ? 'Said.' : 'Whispered to ' + params.player + '.');
        }
        const command = this.spec().find(command => command.name === name);
        if (!command) return text(name + ' is not a tool here.', true);
        const built = buildCommand(name, params);
        if (built.error) return text(built.error, true);
        if (!command.action) {
            try { return text((await executeCommand(this.agent, built)) ?? 'Done.'); } catch (err) { return text(name + ' failed: ' + err.message, true); }
        }
        return this.act(name, built);
    }

    /** Starts an action. One body does one thing: a new action takes the place of the one running. */
    async act(name, built) {
        const replaced = [];
        for (const [number, action] of this.running) {
            action.replaced = true;
            replaced.push(action.name + ' (#' + number + ')');
        }
        const number = ++this.count;
        const action = { name, params: built.params, started: Date.now(), replaced: false };
        const done = Promise.resolve().then(() => executeCommand(this.agent, built)).then(result => ({ result }), error => ({ error }));
        const stopped = replaced.length ? ' This took the place of ' + replaced.join(', ') + ', which stopped.' : '';
        const early = await Promise.race([done, sleep(GRACE_MS)]);
        if (early) return text(this.outcome(action, number, early) + stopped, Boolean(early.error));
        this.running.set(number, action);
        done.then(outcome => {
            this.running.delete(number);
            // an action its own successor (or stop) ended was reported there
            if (action.replaced && outcome.result === undefined && !outcome.error) return;
            this.event({ kind: 'action', text: this.outcome(action, number, outcome) });
        });
        return text('Started ' + name + ' (#' + number + '). It is running now, in the background: it has not finished, so do not call it again and do not wait for it. You get a message when it ends or is cut off.' + stopped);
    }

    outcome(action, number, { result, error }) {
        const label = action.name + ' (#' + number + ')';
        if (error) return label + ' failed after ' + seconds(action.started) + ' s: ' + (error.message ?? error);
        // an action that was interrupted reports nothing (commands/actions.js runAsAction)
        if (result === undefined) return label + ' was cut off after ' + seconds(action.started) + ' s, before it finished: something else took over your body (a reflex, a death, or a player\'s command). It does not resume by itself.';
        return label + ' ended after ' + seconds(action.started) + ' s. ' + String(result).trim();
    }

    /** What the model loop would have been prompted with: handed to the harness instead. */
    onMessage(source, message) {
        // goals are the harness's own; one left in an old memory file is not started
        if (source === 'system' && message.startsWith('You are self-prompting')) return false;
        // "!clear" from a player starts the harness's conversation over
        if (source !== 'system' && /^!clear\b/i.test(message.trim())) this.event({ kind: 'clear', player: source });
        else if (source === 'system') this.event({ kind: 'system', text: message });
        // the speaker's account UUID, so Red can tell Talon's verified player from someone using his name
        else this.event({ kind: 'chat', player: source, uuid: this.agent.bot.players?.[source]?.uuid, text: message });
        return false;
    }

    event(event) {
        this.events.push(event);
        const wait = event.kind === 'chat' ? CHAT_BATCH_MS : BATCH_MS;
        if (this.flush_timer && event.kind === 'chat') { clearTimeout(this.flush_timer); this.flush_timer = null; }
        this.flush_timer ??= setTimeout(() => {
            this.flush_timer = null;
            const events = this.events.splice(0);
            this.posting = this.posting.then(() => this.post(events)).catch(err => console.error('[harness] post failed:', err));
        }, wait);
    }

    online() {
        return Object.keys(this.agent.bot.players ?? {}).filter(name => name !== this.agent.name);
    }

    async scene() {
        const agent = this.agent;
        const query = async (name) => {
            try { return String((await getCommand(name)?.perform(agent)) ?? '').trim(); } catch (err) { return ''; }
        };
        const doing = [...this.running].map(([number, action]) => action.name + ' (#' + number + ', ' + seconds(action.started) + ' s)');
        const label = agent.actions.currentActionLabel;
        const parts = [
            // which modes are on is the modes tool's to say, not every scene's
            (await query('!stats')).replace(/\nAgent Modes:(\n- \w+\((ON|OFF)\))*/, ''),
            await query('!inventory'),
            await query('!entities'),
            'Doing now: ' + (doing.length ? doing.join(', ') : label ? label.replace(/^(action|mode):/, (kind) => kind === 'mode:' ? 'reflex ' : '') : 'nothing') + '.',
            'Players online: ' + (this.online().join(', ') || 'none') + '.',
        ];
        return parts.filter(Boolean).join('\n').slice(0, 4000);
    }

    async post(events) {
        if (!events.length) return;
        const behaviors = this.agent.bot.modes?.flushBehaviorLog?.().trim() ?? '';
        const body = JSON.stringify({ agent: this.agent.name, events, behaviors: behaviors.slice(-600), scene: await this.scene(), online: this.online() });
        for (let attempt = 0; attempt < 4; attempt++) {
            try {
                const res = await fetch(this.config.url, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json', ...(this.token && { authorization: 'Bearer ' + this.token }) },
                    body,
                    signal: AbortSignal.timeout(90_000), // a harness that sleeps is started first
                });
                if (res.ok) return;
                console.error('[harness] the harness answered', res.status, (await res.text()).slice(0, 200));
            } catch (err) {
                console.error('[harness] could not reach the harness:', err.message);
            }
            await sleep(2000 * (attempt + 1));
        }
        if (events.some(event => event.kind === 'chat') && Date.now() - this.told_offline > 60_000) {
            this.told_offline = Date.now();
            this.agent.bot.chat('My brain is not answering. Try again in a minute.');
        }
    }

    /** Says text in the game, whole: a long one goes out as several chat lines. */
    async say(message, to = null) {
        const words = String(message).replace(/\s+/g, ' ').trim().split(' ');
        const lines = [];
        let line = '';
        for (const word of words) {
            if (line && (line + ' ' + word).length > CHAT_LINE) { lines.push(line); line = word; }
            else line = line ? line + ' ' + word : word;
        }
        if (line) lines.push(line);
        for (const [i, chunk] of lines.entries()) {
            if (i > 0) await sleep(350); // a burst of lines is taken for spam
            if (to) this.agent.bot.whisper(to, chunk);
            else this.agent.bot.chat(chunk);
        }
        if (lines.length) sendOutputToServer(this.agent.name, (to ? '(to ' + to + ') ' : '') + lines.join(' '));
    }

    /** One JSON-RPC message of MCP. Returns the response, or null for a notification. */
    async rpc(message) {
        const { id, method, params } = message ?? {};
        if (id === undefined || id === null) return null;
        const result = (value) => ({ jsonrpc: '2.0', id, result: value });
        try {
            switch (method) {
                case 'initialize':
                    return result({ protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mindcraft-' + this.agent.name, version: '1' },
                        instructions: 'The body of ' + this.agent.name + ' in Minecraft. Actions run in the background: the call returns when the action has started, and its end arrives as a message.' });
                case 'ping': return result({});
                case 'tools/list': return result({ tools: this.tools() });
                case 'tools/call': return result(await this.call(params?.name, params?.arguments ?? {}));
                default: return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } };
            }
        } catch (err) {
            console.error('[harness] ' + method + ' failed:', err);
            return { jsonrpc: '2.0', id, error: { code: -32603, message: String(err?.message ?? err) } };
        }
    }

    listen() {
        const server = http.createServer(async (req, res) => {
            const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
            try {
                const path = (req.url ?? '').split('?')[0];
                if (req.method === 'GET' && path === '/health') return send(200, { agent: this.agent.name, running: this.running.size, online: this.online() });
                if (req.method !== 'POST') return send(path === '/mcp' ? 405 : 404);
                let raw = '';
                for await (const chunk of req) raw += chunk;
                let body = null;
                try { body = raw ? JSON.parse(raw) : null; } catch (err) { return send(400, { error: 'not JSON: ' + err.message }); }
                if (path === '/mcp') {
                    const answers = (await Promise.all([].concat(body).map(message => this.rpc(message)))).filter(Boolean);
                    if (!answers.length) return send(202);
                    return send(200, Array.isArray(body) ? answers : answers[0]);
                }
                if (path === '/say') {
                    if (this.token && req.headers.authorization !== 'Bearer ' + this.token) return send(401, { error: 'no' });
                    if (typeof body?.text !== 'string') return send(400, { error: 'say needs text' });
                    // a whisper to someone who has left is dropped: it is never said in the open instead
                    if (body.to !== undefined && body.to !== null && !(typeof body.to === 'string' && this.agent.bot.players[body.to])) return send(409, { error: body.to + ' is not in the game', online: this.online() });
                    await this.say(body.text, body.to ?? null);
                    return send(200, { ok: true, online: this.online() });
                }
                return send(404);
            } catch (err) {
                console.error('[harness] request failed:', err);
                send(500, { error: String(err?.message ?? err) });
            }
        });
        server.on('error', err => console.error('[harness] server error:', err));
        const port = this.config.port ?? 3860;
        server.listen(port, '127.0.0.1', () => console.log('[harness] tools on 127.0.0.1:' + port + ', events to ' + this.config.url));
        this.agent.bot.once('end', () => server.close());
    }
}

/** Hands the agent's thinking to the harness in settings.harness. Called once the bot has spawned. */
export function startHarness(agent) {
    const harness = new Harness(agent);
    // goals belong to the harness: nothing here prompts itself
    agent.self_prompter.start = () => 'Goals are kept by the harness.';
    agent.self_prompter.handleLoad = async () => {};
    // a command a player types, like !stop, still runs as it always did. Everything else that would have prompted
    // the model goes to the harness
    const handleMessage = agent.handleMessage.bind(agent);
    agent.handleMessage = async (source, message, max_responses = null) => {
        if (!source || !message) return false;
        const typed = source !== 'system' && source !== agent.name && containsLegacyCommand(message);
        if (typed && typed !== '!clear') return handleMessage(source, message, max_responses);
        console.log('to the harness, from', source, ':', message);
        return harness.onMessage(source, String(message));
    };
    harness.listen();
    return harness;
}
