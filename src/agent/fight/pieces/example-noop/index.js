// (lab) example-noop: the plumbing's proof (tests/arena/options/example-noop.json). With tactics.example_noop.on it
// logs one line when the bot starts and one at its first combat round, and does nothing else: plan() never takes a
// round. See ../index.js for the hooks a piece may export.
let said = false;
export function install(bot, { opt }) {
    if (opt('tactics.example_noop.on')) console.log('(lab) example-noop: on');
}
export async function plan(agent, { opt }) {
    if (!said && opt('tactics.example_noop.on')) { said = true; console.log('(lab) example-noop: first combat round'); }
    return null;
}
