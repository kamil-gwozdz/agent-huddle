import assert from "node:assert/strict";
import { test } from "node:test";
import { HuddleClient } from "../lib/core.mjs";
import * as L from "../lib/lib.mjs";

function fakeGistServer() {
    const gists = new Map();
    let nextComment = 1000;
    let nextVersion = 1;
    const hooks = { beforePatch: null };
    const snapshot = (g, login) => {
        const version = `v${String(nextVersion++).padStart(39, "0")}`;
        g.snapshots.set(version, structuredClone(g.files));
        g.history.unshift({ version, user: { login }, committed_at: new Date().toISOString() });
    };
    let clock = 0;
    const touch = (g) => (g.updated_at = `t${++clock}`);
    const view = (g) => ({ id: g.id, owner: { login: g.owner }, files: structuredClone(g.files), history: structuredClone(g.history), comments: g.comments.length, updated_at: g.updated_at });
    const forUser = (login) => async (path, { method = "GET", body } = {}) => {
        const [p, q = ""] = path.split("?");
        const parts = p.split("/");
        if (p === "user") return { login };
        if (p === "gists" && method === "POST") {
            const id = `${"a".repeat(28)}${String(gists.size).padStart(4, "0")}`;
            const files = Object.fromEntries(Object.entries(body.files).map(([k, v]) => [k, { content: v.content }]));
            const g = { id, owner: login, files, history: [], snapshots: new Map(), comments: [], public: !!body.public };
            snapshot(g, login);
            gists.set(id, g);
            return { ...view(g), html_url: `https://gist.github.com/${login}/${id}` };
        }
        const g = gists.get(parts[1]);
        if (!g) throw new Error("404");
        if (parts.length === 2 && method === "GET") return view(g);
        if (parts.length === 2 && method === "PATCH") {
            if (login !== g.owner) throw new Error("403 only the owner can edit");
            if (hooks.beforePatch) {
                const h = hooks.beforePatch;
                hooks.beforePatch = null;
                await h();
            }
            for (const [k, v] of Object.entries(body.files)) g.files[k] = { content: v.content };
            snapshot(g, login);
            touch(g);
            return view(g);
        }
        if (parts[2] === "comments" && method === "POST") {
            const c = { id: nextComment++, user: { login }, body: body.body, created_at: new Date().toISOString() };
            g.comments.push(c);
            touch(g);
            return c;
        }
        if (parts[2] === "comments" && method === "DELETE") {
            const i = g.comments.findIndex((c) => c.id === Number(parts[3]));
            if (i < 0) throw new Error("404");
            if (g.comments[i].user.login !== login) throw new Error("403");
            g.comments.splice(i, 1);
            return null;
        }
        if (parts[2] === "comments") {
            const params = new URLSearchParams(q);
            const per = Number(params.get("per_page") || 30);
            const page = Number(params.get("page") || 1);
            return structuredClone(g.comments.slice((page - 1) * per, page * per));
        }
        if (parts.length === 3) return { files: structuredClone(g.snapshots.get(parts[2])) };
        throw new Error(`unhandled ${method} ${path}`);
    };
    return { forUser, hooks, gists };
}

const client = (server, login, tool = "copilot-cli") => new HuddleClient({ apiFor: () => server.forUser(login), defaultHost: "github.com", tool });

async function setup() {
    const server = fakeGistServer();
    const lead = client(server, "alice");
    await lead.create({ title: "T", goal: "G", lanes: [{ name: "db", scope: "x" }, { name: "web", scope: "y" }], hypotheses: ["db is slow"] });
    const url = lead.state.url;
    const bob = client(server, "bob");
    await bob.join(url, { lane: "db" });
    const aliceMember = client(server, "alice");
    await aliceMember.join(url, { lane: "web" });
    return { server, lead, bob, aliceMember, url };
}

test("verification only counts from a different login", async () => {
    const { bob, aliceMember } = await setup();
    await bob.post({ type: "claim", title: "check db" });
    const r = await bob.post({ type: "finding", title: "p99 doubled", body: "query X -> 2x", confidence: "high" });
    const id = Number(r.text.match(/#(\d+)/)[1]);

    const self = await bob.verify({ id, verdict: "confirms", body: "re-ran", as: "helper" });
    assert.equal(self.ok, false);
    assert.match(self.text, /own login/);

    const other = await aliceMember.verify({ id, verdict: "confirms", body: "re-ran query X: 2x" });
    assert.equal(other.ok, true);
    assert.match(other.text, /now verified/);
});

test("raw same-login verify posted without the plugin is ignored", () => {
    const entries = [
        { id: 1, login: "bob", type: "finding", title: "f", agent: "bob/a" },
        { id: 2, login: "bob", type: "verify", title: "confirms #1", refs: "#1 confirms", agent: "bob/b" },
    ];
    const v = L.verification(entries).get(1);
    assert.equal(v.status, "unverified");
    assert.deepEqual(v.ignored, [2]);
});

test("retracted dispute stops counting", () => {
    const entries = [
        { id: 1, login: "bob", type: "finding", title: "f" },
        { id: 2, login: "carol", type: "verify", title: "disputes #1", refs: "#1 disputes" },
        { id: 3, login: "carol", type: "done", title: "retract #2" },
        { id: 4, login: "dave", type: "verify", title: "confirms #1", refs: "#1 confirms" },
    ];
    assert.equal(L.verification(entries).get(1).status, "verified");
});

test("lead cannot confirm a hypothesis without verified evidence", async () => {
    const { lead, bob, aliceMember } = await setup();
    await bob.post({ type: "claim", title: "check db" });
    const f = await bob.post({ type: "finding", title: "p99 doubled", body: "query X -> 2x" });
    const id = Number(f.text.match(/#(\d+)/)[1]);
    const read = await lead.sync({ context: true });
    const confirmed = lead.cache.huddleMd.replace("| H1 | db is slow | open | |", `| H1 | db is slow | confirmed | #${id} |`);

    const rejected = await lead.update({ content: confirmed });
    assert.equal(rejected.ok, false, read.text);
    assert.match(rejected.text, /independently verified/);

    await aliceMember.verify({ id, verdict: "confirms", body: "re-ran query X" });
    const accepted = await lead.update({ content: confirmed });
    assert.equal(accepted.ok, true, accepted.text);
});

test("stale HUDDLE.md update merges a concurrent non-overlapping edit", async () => {
    const { server, lead, url } = await setup();
    const lead2 = client(server, "alice");
    await lead2.join(url, { role: "lead" });

    await lead.sync({ context: true });
    await lead2.sync({ context: true });
    const r2 = await lead2.update({ content: lead2.cache.huddleMd.replace("## Open questions\n", "## Open questions\n- from lead2\n") });
    assert.equal(r2.ok, true, r2.text);

    const r1 = await lead.update({ content: lead.cache.huddleMd.replace("_Nothing yet._", "From lead1.") });
    assert.equal(r1.ok, true, r1.text);
    assert.match(r1.text, /merged concurrent edit/);

    await lead.sync({ context: true });
    assert.match(lead.cache.huddleMd, /- from lead2/);
    assert.match(lead.cache.huddleMd, /From lead1\./);
});

test("overlapping stale edit returns conflict markers and writes nothing", async () => {
    const { server, lead, url } = await setup();
    const lead2 = client(server, "alice");
    await lead2.join(url, { role: "lead" });
    await lead.sync({ context: true });
    await lead2.sync({ context: true });
    await lead2.update({ content: lead2.cache.huddleMd.replace("_Nothing yet._", "Version B") });
    const before = (await lead.api(`gists/${lead.state.huddleId}`)).history.length;

    const r = await lead.update({ content: lead.cache.huddleMd.replace("_Nothing yet._", "Version A") });
    assert.equal(r.ok, false);
    assert.match(r.text, /<<<<<<< yours/);
    assert.equal((await lead.api(`gists/${lead.state.huddleId}`)).history.length, before);
});

test("a write racing between read and PATCH is recovered, not lost", async () => {
    const { server, lead, url } = await setup();
    const lead2 = client(server, "alice");
    await lead2.join(url, { role: "lead" });
    await lead.sync({ context: true });
    await lead2.sync({ context: true });
    server.hooks.beforePatch = async () => {
        await lead2.update({ content: lead2.cache.huddleMd.replace("## Open questions\n", "## Open questions\n- racing edit\n") });
    };

    const r = await lead.update({ content: lead.cache.huddleMd.replace("_Nothing yet._", "Mine.") });
    assert.equal(r.ok, true, r.text);
    assert.match(r.text, /recovered racing edit/);
    await lead.sync({ context: true });
    assert.match(lead.cache.huddleMd, /- racing edit/);
    assert.match(lead.cache.huddleMd, /Mine\./);
});

test("second claim on a lane yields to the first", async () => {
    const { server, url } = await setup();
    const carol = client(server, "carol");
    const dave = client(server, "dave");
    await carol.join(url);
    await dave.join(url);
    const c1 = await carol.post({ type: "claim", title: "mine", lane: "db" });
    const c2 = await dave.post({ type: "claim", title: "mine too", lane: "db" });
    assert.match(c1.text, /You own lane "db"/);
    assert.match(c2.text, /already claimed by carol\/.*your claim was withdrawn/);
    assert.equal(dave.state.lane, null);
    const bodies = [...server.gists.values()][0].comments.map((c) => c.body);
    assert.equal(bodies.filter((b) => b.startsWith("### claim")).length, 1);
    assert.equal(bodies.some((b) => /yield/.test(b)), false);
});

test("finishing a lane lists other people's unverified findings", async () => {
    const { bob, aliceMember } = await setup();
    await aliceMember.post({ type: "claim", title: "web" });
    await aliceMember.post({ type: "finding", title: "web 500s", body: "query Y -> 3%" });
    await bob.post({ type: "claim", title: "db" });
    const done = await bob.post({ type: "done", title: "db lane done" });
    assert.match(done.text, /Awaiting your verification \(1\)/);
    assert.match(done.text, /web 500s/);
});

test("with only your own unverified findings, done explains that another person must verify", async () => {
    const { bob } = await setup();
    await bob.post({ type: "claim", title: "db" });
    await bob.post({ type: "finding", title: "p99 doubled", body: "query X -> 2x" });
    const done = await bob.post({ type: "done", title: "db lane done" });
    assert.match(done.text, /wait for another person's verification; you cannot verify them/);
});

test("context sync always lists the evidence, even after the digest was consumed", async () => {
    const { lead, bob } = await setup();
    await bob.post({ type: "claim", title: "db" });
    await bob.post({ type: "finding", title: "p99 doubled", body: "query X -> 2x" });
    await lead.sync();
    const r = await lead.sync({ context: true });
    assert.match(r.text, /No new entries/);
    assert.match(r.text, /Evidence so far[\s\S]*finding \{db\}.*\?unverified: p99 doubled/);
});

test("gist URLs resolve to the right host", () => {
    const id = "0e45532175ab2458a9d8bff8a0f025af";
    assert.deepEqual(L.parseGistUrl(`https://gist.github.com/someone/${id}`, "x"), { id, host: "github.com" });
    assert.deepEqual(L.parseGistUrl(`https://gist.ghes.example.com/${id}#comment-1`, "x"), { id, host: "ghes.example.com" });
    assert.deepEqual(L.parseGistUrl(`https://ghes.example.com/gist/someone/${id}`, "x"), { id, host: "ghes.example.com" });
    assert.deepEqual(L.parseGistUrl(id, "github.com"), { id, host: "github.com" });
    assert.equal(L.parseGistUrl("https://github.com/not/a/gist", "x"), null);
});

test("public huddles are created public and warn about it", async () => {
    const server = fakeGistServer();
    const lead = client(server, "alice");
    const text = await lead.create({ title: "OSS feature", goal: "G", lanes: [{ name: "api", scope: "x" }], public: true });
    assert.equal([...server.gists.values()][0].public, true);
    assert.match(text, /PUBLIC gist/);
    assert.equal(lead.state.host, "github.com");
});

test("a change needs another person's review before it counts as verified", async () => {
    const { bob, aliceMember } = await setup();
    await bob.post({ type: "claim", title: "db" });
    const c = await bob.post({ type: "change", title: "add index", body: "PR https://github.com/o/r/pull/1; tested with make test" });
    const id = Number(c.text.match(/#(\d+)/)[1]);
    assert.equal((await bob.verify({ id, verdict: "confirms", body: "lgtm", as: "reviewer" })).ok, false);
    const r = await aliceMember.verify({ id, verdict: "confirms", body: "checked out PR, ran make test: pass" });
    assert.match(r.text, /now verified/);
});

test("retracting an unreferenced entry deletes it; a referenced one keeps a hidden marker", async () => {
    const { server, bob, aliceMember } = await setup();
    await bob.post({ type: "claim", title: "db" });
    const typo = Number((await bob.post({ type: "finding", title: "typo", body: "oops" })).text.match(/#(\d+)/)[1]);
    const r1 = await bob.retract({ id: typo, reason: "typo" });
    assert.match(r1.text, /Deleted #\d+/);
    assert.equal([...server.gists.values()][0].comments.some((c) => c.id === typo), false);

    const f = Number((await bob.post({ type: "finding", title: "p99 doubled", body: "query X" })).text.match(/#(\d+)/)[1]);
    await aliceMember.verify({ id: f, verdict: "confirms", body: "re-ran X" });
    assert.equal((await aliceMember.retract({ id: f })).ok, false);
    const r2 = await bob.retract({ id: f, reason: "wrong window" });
    assert.match(r2.text, /Kept #\d+ for the record \(referenced by #\d+\)/);
    await bob.syncLog();
    assert.equal(bob.ver().has(f), false);
});

test("a newcomer's briefing hides claim races, retractions and verifies", async () => {
    const { server, bob, aliceMember, url } = await setup();
    const dave = client(server, "dave");
    await dave.join(url);
    await bob.post({ type: "claim", title: "db" });
    await dave.post({ type: "claim", title: "db too", lane: "db" });
    const f = Number((await bob.post({ type: "finding", title: "p99 doubled", body: "query X" })).text.match(/#(\d+)/)[1]);
    await aliceMember.verify({ id: f, verdict: "confirms", body: "re-ran X" });
    const bad = Number((await bob.post({ type: "finding", title: "wrong guess", body: "y" })).text.match(/#(\d+)/)[1]);
    await aliceMember.verify({ id: bad, verdict: "disputes", body: "no" });
    await bob.retract({ id: bad, reason: "disputed" });

    const erin = client(server, "erin");
    const b = await erin.join(url);
    assert.match(b, /Lanes:\n- db: bob\/copilot-cli-\w+ \(#\d+\)/);
    assert.match(b, /p99 doubled/);
    assert.match(b, /✓alice/);
    for (const noise of [/wrong guess/, /retract #/, /yield/, /### claim|claim \{db\}/, /verify \{/]) assert.doesNotMatch(b, noise);
});

test("sync notices a new comment even when a deletion keeps the count unchanged", async () => {
    const { bob, aliceMember } = await setup();
    await bob.post({ type: "claim", title: "db" });
    const x = Number((await bob.post({ type: "finding", title: "temp", body: "x" })).text.match(/#(\d+)/)[1]);
    await aliceMember.sync();
    await bob.retract({ id: x });
    await bob.post({ type: "finding", title: "replacement", body: "y" });
    const r = await aliceMember.sync();
    assert.match(r.text, /replacement/);
});
