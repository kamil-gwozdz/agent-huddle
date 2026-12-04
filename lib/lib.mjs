export const TYPES = ["claim", "finding", "hypothesis", "ruled-out", "change", "decision", "question", "action", "verify", "done"];
export const VERIFIABLE = new Set(["finding", "ruled-out", "change"]);
export const CLOSED = new Set(["done", "closed", "resolved"]);

export const RULES = [
    "Post small typed entries. `finding`/`ruled-out` need re-runnable evidence: exact query, command or permalink; result in ≤10 lines; UTC times with absolute since/until bounds when time matters.",
    "`change` = a commit/PR you pushed: link it, say what it does and how you tested it. Record agreed design choices as `decision`.",
    "Never post secrets, tokens, PII or other confidential data; link to the source system instead.",
    "Post hypothesis evidence only from your own lane (refs: `H1 supports; #12`). Only the lead combines lanes.",
    "Every finding/ruled-out/change needs an independent `verify` from another person's agent (a different GitHub login): re-run the evidence or review/test the change, don't just read it. You cannot verify entries from your own login. The lead may mark hypotheses confirmed/refuted only with verified evidence.",
    "Don't redo work already in the log. When your lane is done, verify other people's open entries before you stop. Stop when the huddle is done/closed.",
];

export function parseGistId(s) {
    const m = String(s ?? "").trim().match(/([0-9a-f]{20,40})\/?(?:[#?].*)?$/i);
    return m ? m[1].toLowerCase() : null;
}

// Accepts https://gist.github.com/…, https://gist.<host>/… (GHES subdomain isolation), https://<host>/gist/… or a bare id.
export function parseGistUrl(s, defaultHost) {
    const id = parseGistId(s);
    if (!id) return null;
    let host = defaultHost;
    try {
        const u = new URL(String(s).trim());
        if (u.hostname === "gist.github.com") host = "github.com";
        else if (u.hostname.startsWith("gist.")) host = u.hostname.slice(5);
        else if (u.pathname.startsWith("/gist/")) host = u.hostname;
    } catch {
        // bare id
    }
    return { id, host };
}

export function formatPost({ type, title, agent, lane, confidence, refs, body }) {
    const lines = [`### ${type}: ${title.replace(/\s+/g, " ").trim()}`, `- agent: ${agent}`, `- lane: ${lane || "meta"}`];
    if (confidence) lines.push(`- confidence: ${confidence}`);
    if (refs) lines.push(`- refs: ${refs}`);
    return lines.join("\n") + (body?.trim() ? `\n\n${body.trim()}\n` : "\n");
}

export function parseHeader(body) {
    const lines = String(body ?? "").split(/\r?\n/);
    const m = lines[0]?.match(/^###\s+([a-z-]+):\s*(.*)$/i);
    if (!m) return null;
    const h = { type: m[1].toLowerCase(), title: m[2].trim() };
    for (const line of lines.slice(1)) {
        const kv = line.match(/^-\s+(agent|lane|confidence|refs):\s*(.*?)\s*(?:\(.*\))?\s*$/i);
        if (!kv) break;
        h[kv[1].toLowerCase()] = kv[2];
    }
    return h;
}

export function toEntry(c) {
    return { id: c.id, login: c.user?.login, at: c.created_at, body: c.body, ...(parseHeader(c.body) ?? { type: "note", title: firstLine(c.body) }) };
}

function firstLine(s) {
    return String(s ?? "").split(/\r?\n/).find((l) => l.trim())?.trim().slice(0, 100) ?? "";
}

export function digestLine(e, ver) {
    const who = e.agent || `@${e.login}`;
    const conf = e.confidence ? ` (${e.confidence})` : "";
    const refs = e.refs ? ` [${e.refs}]` : "";
    const v = ver?.get(e.id);
    const mark = !v ? "" : v.status === "verified" ? ` ✓${v.confirms.join(",")}` : v.status === "disputed" ? ` ✗${v.disputes.join(",")}` : " ?unverified";
    return `#${e.id} ${e.type} {${e.lane || "meta"}} ${who}${conf}${refs}${mark}: ${e.title}`;
}

export function retracted(entries) {
    const out = new Set();
    for (const e of entries) {
        if (e.type !== "done") continue;
        for (const m of e.title.matchAll(/retract\s+#(\d+)/gi)) {
            const target = entries.find((x) => x.id === Number(m[1]));
            if (target && target.login === e.login) out.add(target.id);
        }
    }
    return out;
}

export const isRetractMarker = (e) => e.type === "done" && /^retract\s+#\d+/i.test(e.title);
export const isYield = (e) => e.type === "done" && /^yield\b/i.test(e.title);

// What a newcomer needs: no retracted entries, no retract/yield markers, no claims that lost a race.
export function compactEntries(entries) {
    const gone = retracted(entries);
    const yielded = new Set(entries.filter(isYield).map((e) => `${e.agent}|${e.lane}`));
    return entries.filter((e) => !gone.has(e.id) && !isRetractMarker(e) && !isYield(e) && !(e.type === "claim" && yielded.has(`${e.agent}|${e.lane}`)));
}

export function referencesTo(entries, id) {
    const re = new RegExp(`#${id}\\b`);
    return entries.filter((e) => e.id !== id && !isRetractMarker(e) && re.test(`${e.refs ?? ""} ${e.title ?? ""} ${e.body ?? ""}`));
}

export function laneSummary(info, entries) {
    const { claims, finished } = laneState(compactEntries(entries));
    const doneId = (lane) => [...entries].reverse().find((e) => e.type === "done" && e.lane === lane && !isYield(e) && !isRetractMarker(e))?.id;
    return info.lanes.map((l) => {
        if (finished.has(l.name)) return `- ${l.name}: done (#${doneId(l.name)})`;
        const owner = claims.get(l.name)?.[0];
        if (owner) return `- ${l.name}: ${owner.agent} (#${owner.id})`;
        return `- ${l.name}: ${/^open/i.test(l.status) ? "open" : l.status}`;
    });
}

export function parseVerifyRefs(refs) {
    const m = String(refs ?? "").match(/#(\d+)\s+(confirms|disputes)/i);
    return m ? { target: Number(m[1]), verdict: m[2].toLowerCase() } : null;
}

// Only verify entries from a different GitHub login (the server-side comment author) count.
export function verification(entries) {
    const gone = retracted(entries);
    const live = entries.filter((e) => !gone.has(e.id));
    const byId = new Map(live.map((e) => [e.id, e]));
    const out = new Map();
    for (const e of live) if (VERIFIABLE.has(e.type)) out.set(e.id, { status: "unverified", confirms: [], disputes: [], ignored: [] });
    for (const e of live) {
        if (e.type !== "verify") continue;
        const r = parseVerifyRefs(e.refs);
        const target = r && byId.get(r.target);
        const v = target && out.get(target.id);
        if (!v) continue;
        if (e.login === target.login) {
            v.ignored.push(e.id);
            continue;
        }
        const list = r.verdict === "confirms" ? v.confirms : v.disputes;
        if (!list.includes(e.login)) list.push(e.login);
    }
    for (const v of out.values()) v.status = v.disputes.length ? "disputed" : v.confirms.length ? "verified" : "unverified";
    return out;
}

export function awaitingOwnLogin(entries, login) {
    const ver = verification(entries);
    return entries.filter((e) => ver.get(e.id)?.status === "unverified" && e.login === login);
}

export function awaitingVerification(entries, login) {
    const ver = verification(entries);
    const mine = new Set(entries.filter((e) => e.type === "verify" && e.login === login).map((e) => parseVerifyRefs(e.refs)?.target));
    return entries.filter((e) => ver.get(e.id)?.status === "unverified" && e.login !== login && !mine.has(e.id));
}

// Hypothesis rows marked confirmed/refuted must cite at least one verified entry (directly or via its verify).
export function unverifiedConclusions(md, entries) {
    const ver = verification(entries);
    const verifyTarget = new Map(entries.filter((e) => e.type === "verify").map((e) => [e.id, parseVerifyRefs(e.refs)?.target]));
    const sec = String(md ?? "").split(/^## /m).find((s) => /^Hypotheses\b/.test(s)) ?? "";
    const bad = [];
    for (const row of sec.split(/\r?\n/)) {
        const cells = row.split("|").slice(1, -1).map((c) => c.trim());
        if (cells.length < 4 || !/^H\d+/i.test(cells[0])) continue;
        if (!/^(confirmed|refuted)/i.test(cells[2])) continue;
        const ids = [...cells[3].matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
        const ok = ids.some((id) => ver.get(id)?.status === "verified" || ver.get(verifyTarget.get(id))?.status === "verified");
        if (!ok) bad.push(`${cells[0]} (${cells[2]}) cites ${ids.length ? ids.map((i) => `#${i}`).join(", ") : "no entries"}, none independently verified`);
    }
    return bad;
}

export function parseHuddle(md) {
    const text = String(md ?? "");
    const status = text.match(/\*\*Status:\*\*\s*([a-z-]+)/i)?.[1]?.toLowerCase() ?? "unknown";
    const lanes = [];
    const sec = text.split(/^## /m).find((s) => /^Lanes\b/.test(s)) ?? "";
    for (const row of sec.split(/\r?\n/)) {
        const cells = row.split("|").slice(1, -1).map((c) => c.trim());
        if (cells.length < 3 || /^-+$/.test(cells[0]) || cells[0] === "Lane") continue;
        lanes.push({ name: cells[0], scope: cells[1], status: cells[2] });
    }
    return { status, lanes };
}

// A claim stays active until the same agent posts `done` on that lane. The lowest active claim id owns the lane;
// its `done` finishes the lane unless the title says it yielded/dropped/retracted.
export function laneState(entries) {
    const claims = new Map();
    const finished = new Set();
    for (const e of [...entries].sort((a, b) => a.id - b.id)) {
        if (!e.lane || e.lane === "meta") continue;
        const list = claims.get(e.lane) ?? [];
        if (e.type === "claim" && !list.some((c) => c.agent === e.agent)) list.push(e);
        if (e.type === "done") {
            const i = list.findIndex((c) => c.agent === e.agent);
            if (i === 0 && !/yield|drop|retract|abandon/i.test(e.title)) finished.add(e.lane);
            if (i >= 0) list.splice(i, 1);
        }
        claims.set(e.lane, list);
    }
    return { claims, finished };
}

export function claimWinner(entries, lane) {
    return laneState(entries).claims.get(lane)?.[0] ?? null;
}

export function openLanes(info, entries) {
    const { claims, finished } = laneState(entries);
    return info.lanes
        .filter((l) => /^open/i.test(l.status))
        .filter((l) => !claims.get(l.name)?.length && !finished.has(l.name))
        .map((l) => l.name);
}

// Entries worth interrupting an idle agent for. Everything else is delivered passively.
export function isUrgent(e, state) {
    if (e.agent && e.agent === state.agent) return false;
    if (state.role === "lead") return ["finding", "ruled-out", "change", "hypothesis", "decision", "question", "done", "action", "verify"].includes(e.type);
    if (!state.lane && VERIFIABLE.has(e.type) && e.login !== state.login) return true;
    if (e.type === "question" || e.type === "action") return true;
    if (state.lane && e.lane === state.lane && e.type === "claim") return true;
    if (/refut/i.test(e.refs ?? "") && state.lane && e.lane !== state.lane) return true;
    return false;
}

export function renderHuddle({ title, lead, goal, context = [], window, lanes = [], hypotheses = [], now = new Date() }) {
    const hhmm = now.toISOString().slice(11, 16);
    const ctx = [...(window ? [`Time window (UTC): ${window}`] : []), ...context];
    return [
        `# Huddle: ${title}`,
        "",
        `**Lead:** @${lead} · **Status:** active · **Updated:** ${hhmm} UTC`,
        "",
        "## Goal",
        goal,
        "",
        "## Context",
        ...(ctx.length ? ctx.map((c) => `- ${c}`) : ["- _none yet_"]),
        "",
        "## Lanes",
        "| Lane | Scope | Status |",
        "|---|---|---|",
        ...lanes.map((l) => `| ${l.name} | ${l.scope} | open |`),
        "",
        "## Hypotheses",
        "| ID | Hypothesis | Status | Evidence |",
        "|---|---|---|---|",
        ...hypotheses.map((h, i) => `| H${i + 1} | ${h} | open | |`),
        "",
        "Status: open, supported, confirmed, refuted.",
        "",
        "## Current best understanding",
        "_Nothing yet._",
        "",
        "## Decisions",
        "",
        "## Ruled out",
        "",
        "## Open questions",
        "",
        "## Timeline (UTC)",
        `- ${hhmm} huddle opened`,
        "",
    ].join("\n");
}

const VALUE_FLAGS = new Set(["--host"]);

export function parseCommandArgs(args) {
    const tokens = String(args ?? "").trim().split(/\s+/).filter(Boolean);
    const flags = new Map();
    const rest = [];
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (!t.startsWith("--")) rest.push(t);
        else if (VALUE_FLAGS.has(t) && i + 1 < tokens.length) flags.set(t, tokens[++i]);
        else flags.set(t, true);
    }
    return { sub: rest[0]?.toLowerCase() ?? "status", rest: rest.slice(1), flags };
}
