#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HuddleClient, SCRIPT_HOW, config, ghApi } from "../../lib/core.mjs";

const USAGE = `Usage (state file comes from join; pass it as --s to every other command):
  huddle.mjs create --tool T [--host H] [--public]   (JSON on stdin: {title, goal, lanes:[{name,scope}], hypotheses?, context?, window?})
  huddle.mjs join <gist-url> [--lane L] [--lead] --tool T
  huddle.mjs post --s F --type T --title "..." [--lane L] [--confidence high|medium|low] [--refs "..."] [--as sub]   (body on stdin)
  huddle.mjs verify --s F --id N --verdict confirms|disputes [--as sub]   (evidence on stdin)
  huddle.mjs retract --s F --id N [--reason "..."]   (withdraw your own entry)
  huddle.mjs sync --s F [--ids 1,2] [--context]
  huddle.mjs update --s F [--base VERSION]   (full HUDDLE.md on stdin)
T = your agent product, e.g. copilot-app, claude-code, codex. Gists are secret unless --public; the host comes from the URL (default github.com, or AGENT_HUDDLE_HOST).`;

function parse(argv) {
    const out = { _: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (!a.startsWith("--")) out._.push(a);
        else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) out[a.slice(2)] = argv[++i];
        else out[a.slice(2)] = true;
    }
    return out;
}

async function stdin() {
    if (process.stdin.isTTY) return "";
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    return Buffer.concat(chunks).toString("utf8");
}

const stateDir = join(process.env.COPILOT_HOME || join(homedir(), ".copilot"), "state", "agent-huddle");

async function main() {
    const [cmd, ...rest] = process.argv.slice(2);
    const a = parse(rest);
    if (!cmd || cmd === "help" || cmd === "--help") return console.log(USAGE);
    const { defaultHost } = config();
    let file = a.s;
    const client = new HuddleClient({
        apiFor: ghApi,
        defaultHost,
        tool: String(a.tool || process.env.AGENT_HUDDLE_TOOL || "agent").replace(/[^\w-]/g, ""),
        how: SCRIPT_HOW,
        onSave: (state) => {
            file ??= join(stateDir, `script-${state.huddleId}-${state.agent.split("/").pop()}.json`);
            mkdirSync(stateDir, { recursive: true });
            writeFileSync(file, JSON.stringify(state, null, 2));
        },
    });
    if (file) client.state = JSON.parse(readFileSync(file, "utf8"));
    const need = () => {
        if (!client.state) throw new Error("Pass --s <state file> from join.");
    };
    let r;
    switch (cmd) {
        case "create":
            r = { ok: true, text: await client.create({ ...JSON.parse(await stdin()), host: a.host, public: !!a.public }) };
            break;
        case "join":
            if (!a._[0]) throw new Error(USAGE);
            r = { ok: true, text: await client.join(a._[0], { lane: a.lane, role: a.lead ? "lead" : "member" }) };
            break;
        case "post":
            need();
            r = await client.post({ type: a.type, title: a.title, lane: a.lane, confidence: a.confidence, refs: a.refs, as: a.as, body: await stdin() });
            break;
        case "verify":
            need();
            r = await client.verify({ id: Number(a.id), verdict: a.verdict, as: a.as, body: await stdin() });
            break;
        case "retract":
            need();
            r = await client.retract({ id: Number(a.id), reason: a.reason === true ? "" : a.reason, as: a.as });
            break;
        case "sync":
            need();
            r = await client.sync({ ids: a.ids ? String(a.ids).split(",").map(Number) : [], context: !!a.context });
            break;
        case "update":
            need();
            r = await client.update({ content: await stdin(), base: a.base });
            break;
        default:
            throw new Error(USAGE);
    }
    if (["create", "join"].includes(cmd)) r.text += `\n\nState file: ${file}\nPass \`--s ${file}\` to every later huddle.mjs command.`;
    console.log(r.text);
    process.exitCode = r.ok ? 0 : 1;
}

main().catch((err) => {
    console.error(`agent-huddle: ${err.message}`);
    process.exitCode = 2;
});
