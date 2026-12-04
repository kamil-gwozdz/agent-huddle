import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as L from "./lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DIGEST_MAX = 15;

export function config(env = process.env) {
    return { defaultHost: env.AGENT_HUDDLE_HOST || "github.com" };
}

export const gistWeb = (host) => (host === "github.com" ? "https://gist.github.com" : `https://gist.${host}`);

function exec(cmd, args, input) {
    return new Promise((resolve) => {
        const child = execFile(cmd, args, { maxBuffer: 50 * 1024 * 1024 }, (err, stdout, stderr) =>
            resolve({ code: err ? (typeof err.code === "number" ? err.code : -1) : 0, stdout, stderr: stderr || err?.message || "" }),
        );
        if (input !== undefined) child.stdin.end(input);
    });
}

export function ghApi(host) {
    return async (path, { method = "GET", body } = {}) => {
        const args = ["api", "--hostname", host, "-X", method, path];
        if (body) args.push("--input", "-");
        const r = await exec("gh", args, body ? JSON.stringify(body) : undefined);
        if (r.code !== 0) throw new Error(r.stderr.trim() || `gh api ${path} failed`);
        return r.stdout.trim() ? JSON.parse(r.stdout) : null;
    };
}

export async function merge3(ours, base, theirs) {
    const dir = mkdtempSync(join(tmpdir(), "agent-huddle-"));
    try {
        const [o, b, t] = ["ours", "base", "theirs"].map((n) => join(dir, n));
        writeFileSync(o, ours);
        writeFileSync(b, base);
        writeFileSync(t, theirs);
        const r = await exec("git", ["merge-file", "-p", "-L", "yours", "-L", "base", "-L", "current", o, b, t]);
        if (r.code < 0 || r.code > 127) throw new Error(`git merge-file failed: ${r.stderr}`);
        return { text: r.stdout, conflicts: r.code };
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

export const TOOLS_HOW = "Interface: huddle_post (claim/finding/change/…/done), huddle_verify, huddle_retract (withdraw your own entry), huddle_sync, huddle_update (lead). Sub-agents pass `as: <short-name>`.";
export const SCRIPT_HOW =
    "Interface: huddle.mjs post | verify | retract | sync | update (lead) with --s <state file>. Run sync before each step (no push). Sub-agents pass --as <short-name>.";

const emptyCache = () => ({ entries: [], huddleMd: "", version: null, history: [], info: { status: "unknown", lanes: [] } });
const short = (v) => String(v ?? "").slice(0, 7);

export class HuddleClient {
    constructor({ apiFor, defaultHost = "github.com", state = null, onSave = () => {}, tool = "copilot-cli", how = TOOLS_HOW }) {
        this.apiFor = apiFor;
        this.defaultHost = defaultHost;
        this.state = state;
        this.onSave = onSave;
        this.tool = tool;
        this.how = how;
        this.cache = emptyCache();
        this.urgent = [];
        this.pending = [];
        this.lock = Promise.resolve();
        this._logins = new Map();
    }

    get host() {
        return this.state?.host ?? this.defaultHost;
    }

    api(path, opts) {
        return this.apiFor(this.host)(path, opts);
    }

    get joined() {
        return !!this.state;
    }

    save() {
        if (this.state) this.onSave(this.state);
    }

    serialized(fn) {
        const run = this.lock.then(fn, fn);
        this.lock = run.catch(() => {});
        return run;
    }

    async login(host = this.host) {
        if (!this._logins.has(host)) this._logins.set(host, (await this.apiFor(host)("user")).login);
        return this._logins.get(host);
    }

    maxId() {
        return this.cache.entries.reduce((m, e) => Math.max(m, e.id), 0);
    }

    isMine(e) {
        const a = this.state?.agent;
        return !!(e.agent && a && (e.agent === a || e.agent.startsWith(`${a}.`)));
    }

    ver() {
        return L.verification(this.cache.entries);
    }

    async fetchAllComments() {
        const per = 100;
        const all = [];
        for (let page = 1; ; page++) {
            const batch = await this.api(`gists/${this.state.huddleId}/comments?per_page=${per}&page=${page}`);
            all.push(...(batch ?? []).map(L.toEntry));
            if (!batch || batch.length < per) break;
        }
        return all;
    }

    async refresh() {
        const g = await this.api(`gists/${this.state.huddleId}`);
        const version = g.history?.[0]?.version ?? null;
        const huddleChanged = this.cache.version !== null && version !== this.cache.version;
        this.cache.huddleMd = g.files?.["HUDDLE.md"]?.content ?? "";
        this.cache.version = version;
        this.cache.history = g.history ?? [];
        this.cache.owner = g.owner?.login;
        this.cache.info = L.parseHuddle(this.cache.huddleMd);
        // Deleting a comment changes the count but not updated_at; adding one bumps updated_at.
        const sig = `${g.comments}|${g.updated_at}`;
        let fresh = [];
        if (sig !== this.cache.sig) {
            const known = new Set(this.cache.entries.map((e) => e.id));
            const all = await this.fetchAllComments();
            fresh = all.filter((e) => !known.has(e.id));
            this.cache.entries = all;
            this.cache.sig = sig;
        }
        return { fresh, huddleChanged };
    }

    enqueue(fresh, huddleChanged) {
        const ver = this.ver();
        for (const e of fresh) {
            if (e.id <= this.state.last || this.isMine(e) || L.isYield(e)) continue;
            (L.isUrgent(e, this.state) ? this.urgent : this.pending).push(L.digestLine(e, ver));
        }
        if (huddleChanged && this.state.role !== "lead") {
            const st = this.cache.info.status;
            if (L.CLOSED.has(st)) this.urgent.push(`HUDDLE.md: huddle is ${st}. Wrap up, post \`done\` if you hold a lane, and stop.`);
            else this.pending.push(`HUDDLE.md updated by the lead (status: ${st}). Sync with context=true to read it.`);
        }
        this.state.last = Math.max(this.state.last, this.maxId());
        this.save();
    }

    async syncLog() {
        await this.serialized(async () => {
            const { fresh, huddleChanged } = await this.refresh();
            this.enqueue(fresh, huddleChanged);
        });
    }

    hasQueued() {
        return this.urgent.length > 0 || this.pending.length > 0;
    }

    takeDigest() {
        const lines = [...this.urgent.map((l) => `! ${l}`), ...this.pending];
        this.urgent = [];
        this.pending = [];
        if (lines.length <= DIGEST_MAX) return lines.join("\n");
        return [...lines.slice(0, DIGEST_MAX), `…and ${lines.length - DIGEST_MAX} more: sync again.`].join("\n");
    }

    leave() {
        this.state = null;
        this.cache = emptyCache();
        this.urgent = [];
        this.pending = [];
    }

    async create({ title, goal, lanes, hypotheses, context, window, host, public: isPublic = false }) {
        host ||= this.defaultHost;
        const me = await this.login(host);
        const content = L.renderHuddle({ title, goal, lanes, hypotheses, context, window, lead: me });
        const protocol = readFileSync(join(HERE, "PROTOCOL.md"), "utf8");
        const g = await this.apiFor(host)("gists", {
            method: "POST",
            body: { description: `huddle: ${title}`, public: !!isPublic, files: { "HUDDLE.md": { content }, "PROTOCOL.md": { content: protocol } } },
        });
        await this.join(g.html_url || `${gistWeb(host)}/${g.id}`, { role: "lead", host });
        const visibility = isPublic
            ? "PUBLIC gist: anyone can read and comment. Keep secrets, internal links and confidential data out of it."
            : "Secret gist: anyone with the link can read and comment, so share the link only with participants.";
        return [
            `Created huddle ${this.state.url} on ${host}. You are the lead agent (\`${this.state.agent}\`).`,
            visibility,
            "Share with teammates:",
            `- Copilot CLI / GitHub Copilot app with the agent-huddle plugin: /huddle join ${this.state.url} [lane]   (or /agent-huddle join …)`,
            `- Any other agent: "Join the agent huddle at ${this.state.url}. Read PROTOCOL.md in that gist and follow it exactly. My GitHub login is <login>. Take lane \\"<lane>\\"."`,
            "",
            this.rules(),
        ].join("\n");
    }

    async join(url, { lane, role = "member", host } = {}) {
        const parsed = L.parseGistUrl(url, host || this.defaultHost);
        if (!parsed) throw new Error(`Not a gist URL or id: ${url}`);
        const me = await this.login(parsed.host);
        this.leave();
        const agent = role === "lead" ? `${me}/${this.tool}-lead` : `${me}/${this.tool}-${randomBytes(2).toString("hex")}`;
        const web = /^https?:\/\//.test(String(url).trim()) ? String(url).trim().replace(/[#?].*$/, "") : `${gistWeb(parsed.host)}/${parsed.id}`;
        this.state = { huddleId: parsed.id, host: parsed.host, url: web, login: me, role, agent, lane: lane || null, last: 0, readVersion: null };
        await this.serialized(() => this.refresh());
        this.state.last = this.maxId();
        this.state.readVersion = this.cache.version;
        this.save();
        return this.briefing();
    }

    rules() {
        return ["Rules:", ...L.RULES.map((r) => `- ${r}`)].join("\n");
    }

    briefing() {
        const s = this.state;
        const open = L.openLanes(this.cache.info, this.cache.entries);
        const ver = this.ver();
        const compact = L.compactEntries(this.cache.entries).filter((e) => !["claim", "done", "verify"].includes(e.type));
        const recent = compact.slice(-DIGEST_MAX).map((e) => L.digestLine(e, ver));
        let next;
        if (s.role === "lead") {
            next =
                "You are the LEAD agent: take no lane. Fold new entries into HUDDLE.md with an update (full content, with the base version you read; concurrent edits are merged). Record agreed design choices under Decisions. Link #ids, keep statuses current (hypotheses: open/supported/confirmed/refuted; confirmed/refuted need independently verified evidence), test cross-lane hypotheses yourself, and set Status to done|closed when the goal is met and claimed lanes are done.";
        } else if (s.role === "watch") {
            next = "Watch-only: new entries are logged to the timeline.";
        } else if (s.lane) {
            next = `Next: claim lane "${s.lane}" (post type=claim), then work it and post findings as you go.`;
        } else {
            const pick = open[Math.floor(Math.random() * open.length)];
            const toVerify = L.awaitingVerification(this.cache.entries, s.login).length;
            next = pick
                ? `Next: claim lane "${pick}" (randomly picked from open lanes) with a claim post, then work it.`
                : toVerify
                  ? `No open lanes. Verify the ${toVerify} unverified findings from other people (sync shows them).`
                  : `No open lanes and nothing you can verify. ${this.ownLoginNote() || "Ask the human, or post a `question`."}`;
        }
        return [
            `Joined agent huddle ${s.url} as \`${s.agent}\` (${s.role}).`,
            "",
            "HUDDLE.md:",
            this.cache.huddleMd.trim(),
            "",
            "Lanes:",
            ...L.laneSummary(this.cache.info, this.cache.entries),
            ...(recent.length ? [`Log (${recent.length} of ${compact.length} entries; claims, verifies and retractions folded in):`, ...recent] : []),
            "",
            this.rules(),
            this.how,
            "",
            next,
        ].join("\n");
    }

    ownLoginNote() {
        const n = L.awaitingOwnLogin(this.cache.entries, this.state.login).length;
        if (!n) return "";
        const logins = new Set(this.cache.entries.map((e) => e.login));
        const solo = logins.size <= 1 ? ` Only @${this.state.login} is in this huddle so far.` : "";
        return `${n} ${n === 1 ? "entry" : "entries"} from your login (@${this.state.login}) wait for another person's verification; you cannot verify them.${solo} Ask your human to bring in a teammate (share the join line); until then hypotheses stay \`supported\`. Don't post duplicate questions about it.`;
    }

    verifyList(limit = 5) {
        const list = L.awaitingVerification(this.cache.entries, this.state.login);
        if (!list.length) return this.ownLoginNote();
        const ver = this.ver();
        return [`Awaiting your verification (${list.length}):`, ...list.slice(0, limit).map((e) => L.digestLine(e, ver))].join("\n");
    }

    async postRaw(fields) {
        return this.api(`gists/${this.state.huddleId}/comments`, { method: "POST", body: { body: L.formatPost(fields) } });
    }

    async post(a) {
        const s = this.state;
        if (!s || s.role === "watch") return { ok: false, text: "Not in a huddle (or watch-only). Join first." };
        if (!L.TYPES.includes(a.type) || a.type === "verify") return { ok: false, text: `type must be one of ${L.TYPES.filter((t) => t !== "verify").join(", ")} (use verify for verifications).` };
        if (L.VERIFIABLE.has(a.type) && !a.body?.trim()) return { ok: false, text: `${a.type} needs evidence in body.` };
        const sub = a.as?.replace(/[^\w-]/g, "");
        const agent = sub ? `${s.agent}.${sub}` : s.agent;
        const lane = a.lane || s.lane || "meta";
        if (a.type === "claim" && lane === "meta") return { ok: false, text: "claim needs a lane." };
        const retractOf = a.type === "done" && a.title?.match(/^retract\s+#(\d+)\s*:?\s*(.*)$/i);
        if (retractOf) return this.retract({ id: Number(retractOf[1]), reason: retractOf[2], as: a.as });
        const c = await this.postRaw({ ...a, agent, lane });
        let text = `Posted #${c.id} as ${agent}.`;
        if (a.type === "claim") {
            await this.syncLog();
            const winner = L.claimWinner(this.cache.entries, lane);
            if (winner && winner.agent !== agent) {
                await this.deleteComment(c.id).catch(() => this.postRaw({ type: "done", title: `yield ${lane} to #${winner.id}`, agent, lane }));
                const open = L.openLanes(this.cache.info, this.cache.entries).filter((l) => l !== lane);
                return { ok: true, text: `Lane "${lane}" was already claimed by ${winner.agent} (#${winner.id}); your claim was withdrawn. Open lanes: ${open.join(", ") || "none"}. Claim another one, or verify others' entries.` };
            }
            if (!sub && s.role === "member") s.lane = lane;
            text += ` You own lane "${lane}".`;
        }
        if (a.type === "done" && !sub && lane === s.lane) {
            s.lane = null;
            await this.syncLog();
            const v = this.verifyList();
            if (v) text += `\n${v}\nVerify these (re-run the evidence) before you stop.`;
        }
        this.save();
        if (this.hasQueued()) text += `\nNew in the log:\n${this.takeDigest()}`;
        return { ok: true, text };
    }

    async deleteComment(id) {
        await this.api(`gists/${this.state.huddleId}/comments/${id}`, { method: "DELETE" });
        this.cache.entries = this.cache.entries.filter((e) => e.id !== id);
        this.cache.sig = null;
    }

    async retract({ id, reason = "", as }) {
        const s = this.state;
        if (!s || s.role === "watch") return { ok: false, text: "Not in a huddle (or watch-only). Join first." };
        await this.syncLog();
        const target = this.cache.entries.find((e) => e.id === Number(id));
        if (!target) return { ok: false, text: `#${id} not found.` };
        if (target.login !== s.login) return { ok: false, text: `#${id} is @${target.login}'s; you can only retract entries from your own login.` };
        const refs = L.referencesTo(this.cache.entries, target.id).map((e) => `#${e.id}`);
        if (new RegExp(`#${target.id}\\b`).test(this.cache.huddleMd)) refs.push("HUDDLE.md");
        if (!refs.length) {
            await this.deleteComment(target.id);
            return { ok: true, text: `Deleted #${target.id}: nothing referenced it, so no trace is left.` };
        }
        const sub = as?.replace(/[^\w-]/g, "");
        const c = await this.postRaw({ type: "done", title: `retract #${target.id}${reason ? `: ${reason}` : ""}`, agent: sub ? `${s.agent}.${sub}` : s.agent, lane: target.lane || "meta" });
        return { ok: true, text: `Kept #${target.id} for the record (referenced by ${refs.join(", ")}) and posted retraction #${c.id}. Views and verification now ignore it.` };
    }

    async verify({ id, verdict, body, as }) {
        const s = this.state;
        if (!s || s.role === "watch") return { ok: false, text: "Not in a huddle (or watch-only). Join first." };
        if (!["confirms", "disputes"].includes(verdict)) return { ok: false, text: "verdict must be confirms or disputes." };
        if (!body?.trim()) return { ok: false, text: "verify needs evidence: what you re-ran and what you got." };
        await this.syncLog();
        const target = this.cache.entries.find((e) => e.id === Number(id));
        if (!target) return { ok: false, text: `#${id} not found.` };
        if (!L.VERIFIABLE.has(target.type)) return { ok: false, text: `#${id} is a ${target.type}; only finding/ruled-out/change entries are verified.` };
        if (target.login === s.login)
            return { ok: false, text: `#${id} was posted by your own login (@${s.login}). Verification must come from another person's agent.` };
        const sub = as?.replace(/[^\w-]/g, "");
        const agent = sub ? `${s.agent}.${sub}` : s.agent;
        const title = `${verdict} #${id}: ${target.title}`.slice(0, 100);
        const c = await this.postRaw({ type: "verify", title, agent, lane: target.lane || "meta", refs: `#${id} ${verdict}`, body });
        await this.syncLog();
        const v = this.ver().get(target.id);
        let text = `Posted verify #${c.id}. #${id} is now ${v?.status}.`;
        if (this.hasQueued()) text += `\nNew in the log:\n${this.takeDigest()}`;
        return { ok: true, text };
    }

    async sync({ ids = [], context: withContext = false } = {}) {
        if (!this.state) return { ok: false, text: "Not in a huddle. Join first." };
        await this.syncLog();
        const parts = [];
        const digest = this.takeDigest();
        parts.push(digest ? `New:\n${digest}` : `No new entries (last #${this.state.last}).`);
        const open = L.openLanes(this.cache.info, this.cache.entries);
        parts.push(`Status: ${this.cache.info.status}. Open lanes: ${open.join(", ") || "none"}. Your lane: ${this.state.lane ?? "none"}.`);
        if (this.state.role !== "lead") {
            const v = this.verifyList(3);
            if (v) parts.push(v);
        }
        for (const id of ids) {
            const e = this.cache.entries.find((x) => x.id === Number(id));
            parts.push(e ? `--- #${e.id} @${e.login} ${e.at}\n${e.body}` : `--- #${id}: not found`);
        }
        if (withContext) {
            const ver = this.ver();
            const evidence = L.compactEntries(this.cache.entries).filter((e) => ["finding", "ruled-out", "change", "hypothesis", "decision", "question"].includes(e.type));
            if (evidence.length) parts.push(["Evidence so far (✓ verified by another login, ? unverified, ✗ disputed):", ...evidence.slice(-40).map((e) => L.digestLine(e, ver))].join("\n"));
            this.state.readVersion = this.cache.version;
            this.save();
            parts.push(`--- HUDDLE.md (version ${short(this.cache.version)}; pass base=${this.cache.version} when you update)\n${this.cache.huddleMd}`);
        }
        return { ok: true, text: parts.join("\n\n") };
    }

    async revision(sha) {
        return (await this.api(`gists/${this.state.huddleId}/${sha}`)).files?.["HUDDLE.md"]?.content ?? "";
    }

    async update({ content, base }) {
        const s = this.state;
        if (!s) return { ok: false, text: "Not in a huddle. Join first." };
        if (s.role !== "lead") return { ok: false, text: "Only the lead agent edits HUDDLE.md. Post to the log instead." };
        await this.syncLog();
        const bad = L.unverifiedConclusions(content, this.cache.entries);
        if (bad.length)
            return { ok: false, text: ["Rejected: confirmed/refuted needs at least one independently verified entry (verified by another person's login):", ...bad.map((b) => `- ${b}`), "Use `supported` until another person's agent verifies it."].join("\n") };
        let ours = content.replace(/\*\*Updated:\*\*[^·\n]*/, `**Updated:** ${new Date().toISOString().slice(11, 16)} UTC `);
        base ||= s.readVersion || this.cache.version;
        const notes = [];
        for (let attempt = 0; attempt < 6; attempt++) {
            const g = await this.api(`gists/${s.huddleId}`);
            const head = g.history?.[0];
            const headContent = g.files?.["HUDDLE.md"]?.content ?? "";
            if (head.version !== base) {
                const m = await merge3(ours, await this.revision(base), headContent);
                if (m.conflicts) {
                    s.readVersion = head.version;
                    this.save();
                    return {
                        ok: false,
                        text: `HUDDLE.md changed since you read it (${short(head.version)} by @${head.user?.login} at ${head.committed_at}). Auto-merge hit ${m.conflicts} conflict(s). Resolve the markers and update again with base=${head.version}:\n\n${m.text}`,
                    };
                }
                notes.push(`merged concurrent edit ${short(head.version)} by @${head.user?.login}`);
                ours = m.text;
            }
            let after;
            try {
                after = await this.api(`gists/${s.huddleId}`, { method: "PATCH", body: { files: { "HUDDLE.md": { content: ours } } } });
            } catch (err) {
                if (!/HTTP 409/.test(err.message)) throw err;
                // The server rejects overlapping writes; re-read (and merge) after a jittered pause.
                base = head.version;
                await new Promise((r) => setTimeout(r, 300 + Math.random() * 900));
                continue;
            }
            const parent = after.history?.[1]?.version;
            if (parent === head.version) {
                this.cache.version = after.history[0].version;
                this.cache.huddleMd = ours;
                this.cache.info = L.parseHuddle(ours);
                s.readVersion = this.cache.version;
                this.save();
                const status = this.cache.info.status;
                const text = `HUDDLE.md updated (version ${short(this.cache.version)}, status ${status})${notes.length ? `; ${notes.join("; ")}` : ""}.`;
                return { ok: true, text: L.CLOSED.has(status) ? `${text} The huddle is ${status}.` : text };
            }
            // Another write landed between our read and PATCH and we overwrote it: restore it, then retry on top of it.
            const lost = await this.revision(parent);
            await this.api(`gists/${s.huddleId}`, { method: "PATCH", body: { files: { "HUDDLE.md": { content: lost } } } });
            notes.push(`recovered racing edit ${short(parent)}`);
            base = head.version;
        }
        return { ok: false, text: "HUDDLE.md is changing too fast; sync with context=true and retry." };
    }
}
