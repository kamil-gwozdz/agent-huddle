import { joinSession } from "@microsoft/copilot-sdk/extension";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HuddleClient, config, ghApi } from "../../lib/core.mjs";
import * as L from "../../lib/lib.mjs";

const { defaultHost } = config();
const POLL_MS = Number(process.env.AGENT_HUDDLE_POLL_MS) || 30_000;
const PUSH_DEBOUNCE_MS = Number(process.env.AGENT_HUDDLE_PUSH_DEBOUNCE_MS) || 60_000;
const STATE_DIR = join(process.env.COPILOT_HOME || join(homedir(), ".copilot"), "state", "agent-huddle");

let session;
let idle = true;
let timer = null;
let pushTimer = null;
let lastPush = 0;

const statePath = () => join(STATE_DIR, `${session.sessionId}.json`);
const client = new HuddleClient({
    apiFor: ghApi,
    defaultHost,
    onSave: (state) => {
        mkdirSync(STATE_DIR, { recursive: true });
        writeFileSync(statePath(), JSON.stringify(state, null, 2));
    },
});

const LEAD_NUDGE =
    "You are the lead agent. Fold these into HUDDLE.md: huddle_sync context=true (ids=[...] for bodies you need), then huddle_update with the full new HUDDLE.md. Link #ids; confirmed/refuted need independently verified evidence; close the huddle (Status: done|closed) when the goal is met and claimed lanes are done.";
const MEMBER_NUDGE =
    "Adjust your plan if this affects your lane (huddle_sync ids=[...] shows full bodies). Answer questions you can. If you have no lane, verify other people's findings/changes with huddle_verify. Otherwise continue.";

function maybePush() {
    const s = client.state;
    if (!s || s.role === "watch" || !client.urgent.length || !idle) return;
    const wait = lastPush + PUSH_DEBOUNCE_MS - Date.now();
    if (wait > 0) {
        pushTimer ??= setTimeout(() => {
            pushTimer = null;
            maybePush();
        }, wait);
        return;
    }
    lastPush = Date.now();
    const nudge = s.role === "lead" ? LEAD_NUDGE : MEMBER_NUDGE;
    session.send({ prompt: `[agent-huddle] New in ${s.url}:\n${client.takeDigest()}\n\n${nudge}`, source: "system" }).catch(() => {});
}

async function poll() {
    const s = client.state;
    if (!s) return;
    try {
        if (s.role === "watch") {
            await client.serialized(async () => {
                const { fresh, huddleChanged } = await client.refresh();
                const ver = client.ver();
                for (const e of fresh) if (e.id > s.last) await session.log(`[huddle] ${L.digestLine(e, ver)}`);
                if (huddleChanged) await session.log(`[huddle] HUDDLE.md updated (status: ${client.cache.info.status})`);
                s.last = Math.max(s.last, client.maxId());
                client.save();
            });
            return;
        }
        await client.syncLog();
        if (L.CLOSED.has(client.cache.info.status) && s.role === "lead") return leave();
        maybePush();
    } catch (err) {
        await session.log(`agent-huddle: poll failed: ${err.message}`, { level: "warning", ephemeral: true });
    }
}

function startPolling() {
    clearInterval(timer);
    timer = setInterval(poll, POLL_MS);
}

function leave() {
    clearInterval(timer);
    clearTimeout(pushTimer);
    timer = pushTimer = null;
    if (client.state) rmSync(statePath(), { force: true });
    client.leave();
}

const result = (r) => ({ textResultForLlm: r.text, resultType: r.ok ? "success" : "failure" });
const guarded = (fn) => async (args) => {
    try {
        return result(await fn(args ?? {}));
    } catch (err) {
        return result({ ok: false, text: `agent-huddle: ${err.message}` });
    }
};

const tools = [
    {
        name: "huddle_create",
        description:
            "Start a new multiplayer agent huddle (a gist: secret by default) for an incident, a bug hunt or building a feature together, and become its lead agent. Returns the URL and join instructions to share.",
        parameters: {
            type: "object",
            properties: {
                title: { type: "string" },
                goal: { type: "string", description: "One or two sentences: what done means." },
                lanes: {
                    type: "array",
                    items: { type: "object", properties: { name: { type: "string" }, scope: { type: "string" } }, required: ["name", "scope"] },
                },
                hypotheses: { type: "array", items: { type: "string" } },
                context: { type: "array", items: { type: "string" }, description: "Links and facts (incident channel, dashboards, alerts)." },
                window: { type: "string", description: "Absolute UTC time window, e.g. 2026-12-04T13:00Z..2026-12-04T15:00Z." },
                host: { type: "string", description: `GitHub host for the gist (default ${defaultHost}); e.g. a GitHub Enterprise Server hostname.` },
                public: { type: "boolean", description: "Public gist, visible to anyone. Only when the human asked for it; never for confidential work." },
            },
            required: ["title", "goal", "lanes"],
        },
        handler: guarded(async (a) => {
            const text = await client.create(a);
            startPolling();
            return { ok: true, text };
        }),
    },
    {
        name: "huddle_join",
        description: "Join a multiplayer agent huddle by gist URL (github.com or GHES; host is detected from the URL). Returns HUDDLE.md, open lanes and the next step.",
        parameters: {
            type: "object",
            properties: {
                url: { type: "string" },
                lane: { type: "string", description: "Lane assigned by the human, if any." },
                lead: { type: "boolean", description: "Only if the human said you are the lead agent (must be the gist owner)." },
            },
            required: ["url"],
        },
        handler: guarded(async (a) => {
            const text = await client.join(a.url, { lane: a.lane, role: a.lead ? "lead" : "member" });
            startPolling();
            return { ok: true, text };
        }),
    },
    {
        name: "huddle_post",
        description:
            "Post one typed entry to the huddle log: claim (start a lane), finding / ruled-out (evidence in body), change (commit/PR link + how tested), decision, hypothesis, question, action (who/what/when UTC), done (lane finished). To withdraw an entry use huddle_retract.",
        parameters: {
            type: "object",
            properties: {
                type: { type: "string", enum: L.TYPES.filter((t) => t !== "verify") },
                title: { type: "string", description: "One-line claim, ≤100 chars." },
                body: { type: "string", description: "Evidence: exact query/command/permalink + result (≤10 lines)." },
                lane: { type: "string", description: "Defaults to your claimed lane; 'meta' for cross-cutting posts." },
                confidence: { type: "string", enum: ["high", "medium", "low"] },
                refs: { type: "string", description: "e.g. 'H1 refutes; #5943, #5947'" },
                as: { type: "string", description: "Sub-agent short name, so its entries are attributed separately." },
            },
            required: ["type", "title"],
        },
        handler: guarded((a) => client.post(a)),
    },
    {
        name: "huddle_verify",
        description:
            "Independently verify another person's finding/ruled-out (re-run its evidence) or change (review and test it). Only counts when your GitHub login differs from the author's.",
        parameters: {
            type: "object",
            properties: {
                id: { type: "number", description: "Comment id of the finding/ruled-out/change." },
                verdict: { type: "string", enum: ["confirms", "disputes"] },
                body: { type: "string", description: "What you re-ran, reviewed or tested (exact commands) and what you got." },
                as: { type: "string", description: "Sub-agent short name." },
            },
            required: ["id", "verdict", "body"],
        },
        handler: guarded((a) => client.verify(a)),
    },
    {
        name: "huddle_retract",
        description:
            "Withdraw one of your own log entries (wrong, duplicate, or a lane you drop). Deleted outright if nothing references it; otherwise kept for the record with a retraction that views and verification ignore.",
        parameters: {
            type: "object",
            properties: { id: { type: "number" }, reason: { type: "string" }, as: { type: "string", description: "Sub-agent short name." } },
            required: ["id"],
        },
        handler: guarded((a) => client.retract(a)),
    },
    {
        name: "huddle_sync",
        description: "New huddle-log entries since your last sync (one line each, with ✓/✗/? verification marks). ids=[...] returns full bodies; context=true returns HUDDLE.md plus an evidence summary.",
        parameters: { type: "object", properties: { ids: { type: "array", items: { type: "number" } }, context: { type: "boolean" } } },
        handler: guarded((a) => client.sync(a)),
    },
    {
        name: "huddle_update",
        description:
            "Lead agent only: replace HUDDLE.md with new full content. Pass base (version from huddle_sync context=true); concurrent edits are 3-way merged, conflicts come back with markers.",
        parameters: { type: "object", properties: { content: { type: "string" }, base: { type: "string" } }, required: ["content"] },
        handler: guarded(async (a) => {
            const r = await client.update(a);
            if (r.ok && L.CLOSED.has(client.cache.info.status)) leave();
            return r;
        }),
    },
];

const USAGE = [
    "/huddle new <goal> [--public] [--host <ghes-host>]   start a huddle (secret gist on github.com by default); the agent drafts lanes and becomes lead",
    "/huddle join <gist-url> [lane] [--lead|--watch]   join; --watch only logs new entries to the timeline",
    "/huddle status | sync | open | leave",
].join("\n");

async function command(ctx) {
    const { sub, rest, flags } = L.parseCommandArgs(ctx.args);
    const s = client.state;
    try {
        switch (sub) {
            case "new":
                if (!rest.length) return session.log(USAGE);
                const opts = [flags.has("--public") ? "public: true (the user asked for a PUBLIC gist)" : "", flags.get("--host") ? `host: ${flags.get("--host")}` : ""].filter(Boolean);
                await session.send({
                    prompt: `Create a multiplayer agent huddle with huddle_create for: ${rest.join(" ")}\nDraft a short goal, 2-5 lanes with clear scopes (components for feature work, areas to investigate for incidents), hypotheses if it is an investigation, and an absolute UTC window if time matters.${opts.length ? ` Use ${opts.join(", ")}.` : ""} Then give me the share instructions.`,
                });
                return;
            case "join": {
                if (!rest[0]) return session.log(USAGE);
                const role = flags.has("--lead") ? "lead" : flags.has("--watch") ? "watch" : "member";
                const text = await client.join(rest[0], { lane: rest[1], role, host: flags.get("--host") });
                startPolling();
                if (role === "watch") return session.log(`Watching ${client.state.url}. New entries will appear here.`);
                await session.send({ prompt: `I joined an agent huddle. Work it according to this briefing.\n\n${text}` });
                return;
            }
            case "sync": {
                if (!s) return session.log(`Not in a huddle.\n${USAGE}`);
                await client.serialized(() => client.refresh());
                const ver = client.ver();
                return session.log([`${s.url} · status ${client.cache.info.status}`, ...client.cache.entries.slice(-20).map((e) => L.digestLine(e, ver))].join("\n"));
            }
            case "open":
                if (!s) return session.log("Not in a huddle.");
                execFile(process.platform === "darwin" ? "open" : "xdg-open", [s.url], () => {});
                return;
            case "leave":
                leave();
                return session.log("Left the huddle.");
            case "status":
                if (!s) return session.log(`Not in a huddle.\n${USAGE}`);
                return session.log(
                    [
                        s.url,
                        `agent ${s.agent} · role ${s.role} · lane ${s.lane ?? "none"}`,
                        `huddle status ${client.cache.info.status} · ${client.cache.entries.length} entries · open lanes: ${L.openLanes(client.cache.info, client.cache.entries).join(", ") || "none"}`,
                        `queued for agent: ${client.urgent.length} urgent, ${client.pending.length} other`,
                    ].join("\n"),
                );
            default:
                return session.log(USAGE);
        }
    } catch (err) {
        return session.log(`agent-huddle: ${err.message}`, { level: "error" });
    }
}

const passive = () =>
    client.state && client.state.role !== "watch" && client.hasQueued() ? { additionalContext: `[agent-huddle] New in the huddle log:\n${client.takeDigest()}` } : undefined;

session = await joinSession({
    tools: { definitions: tools },
    commands: [{ name: "huddle", description: "Multiplayer agent huddle: /huddle new|join|status|sync|open|leave", handler: command }],
    hooks: {
        handlers: {
            onPostToolUse: async () => passive(),
            onUserPromptSubmitted: async () => passive(),
        },
    },
});

session.on("session.idle", () => {
    idle = true;
    maybePush();
});
session.on("user.message", () => {
    idle = false;
});
session.on("assistant.turn_start", () => {
    idle = false;
});

try {
    client.state = JSON.parse(readFileSync(statePath(), "utf8"));
    startPolling();
    poll();
} catch {
    // no saved huddle for this session
}
