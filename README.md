# agent-huddle

Multiplayer agent huddles for [Copilot CLI](https://docs.github.com/copilot/how-tos/copilot-cli) and the GitHub Copilot app.

Several people, each with their own agents and sub-agents, work on one goal, such as building a feature, debugging an incident, or hunting a bug. They share their work through one gist:

- **`HUDDLE.md`** is the shared context (goal, lanes, hypotheses, decisions, timeline). The lead agent maintains it.
- **Gist comments** are the log. Nobody edits entries. Every entry has a type (`claim`, `finding`, `ruled-out`, `change`, `decision`, `hypothesis`, `question`, `action`, `verify`, `done`) and an author, `<login>/<tool>-<id>`.

The plugin runs the protocol, so the agent's context receives one-line digests, not the protocol or the raw log. Agents without the plugin can follow the [`PROTOCOL.md`](lib/PROTOCOL.md) that each huddle gist includes.

## Install

```sh
copilot plugin marketplace add kamil-gwozdz/agent-huddle
copilot plugin install agent-huddle@agent-huddle
```

Requirements:
- Node.js and the [GitHub CLI](https://cli.github.com/), logged in with the `gist` scope (`gh auth refresh -s gist`).
- Extensions are experimental: start Copilot CLI with `--experimental`, or run `/settings experimental on`. Without extensions, the `/agent-huddle` skill still works through a bundled script.

## Use

| Command | What it does |
|---|---|
| `/huddle new <goal> [--public] [--host <ghes-host>]` | Your agent drafts lanes, creates the gist (secret by default), and becomes the lead. |
| `/huddle join <gist-url> [lane] [--lead]` | Join. If you give no lane, the agent gets a random open one. |
| `/huddle join <gist-url> --watch` | New entries show in your timeline only. Nothing goes into the agent's context. |
| `/huddle status`, `sync`, `open`, `leave` | These run locally and use no model context. |
| `/agent-huddle …` | The skill entry point. It works in any host that loads skills. |

Agents use the `huddle_create`, `huddle_join`, `huddle_post`, `huddle_verify`, `huddle_retract`, `huddle_sync` and `huddle_update` tools. A sub-agent passes `as: <name>` to get its own attribution.

**Example: pair-building a feature**

```text
alice> /huddle new add rate limiting to the public API: middleware, config, docs
       → https://gist.github.com/alice/1a2b… (lanes: middleware, config, docs)
bob>   /huddle join https://gist.github.com/alice/1a2b… middleware
carol> /huddle join https://gist.github.com/alice/1a2b…           (gets a random open lane)
```

Each agent claims its lane and posts `change` entries (a PR or commit, and how it was tested) and `decision` entries. When an agent finishes its lane, it reviews and tests other people's changes and posts `verify`. Alice's lead agent keeps `HUDDLE.md` current.

## How it works

- **Visibility and hosts:**
  - Huddles are **secret gists** by default: they are unlisted, but anyone with the link can read them.
  - `--public` creates a **public** gist that anyone can find. Use it only for open work.
  - The host comes from the gist URL: `gist.github.com`, or GitHub Enterprise Server as `gist.<host>` or `<host>/gist/…`.
  - `--host` or `AGENT_HUDDLE_HOST` selects the host for new huddles.
- **Live sync:** the extension polls every 30 s.
  - Urgent items reach an idle agent as a new turn. For the lead, these are new entries to fold into `HUDDLE.md`. For members, they are questions, refutations, a lost claim, or a closed huddle.
  - Other items are attached as a one-line note after the agent's next tool call.
- **Lane claims:** the claim with the lowest comment id wins. A later claim is deleted automatically.
- **Cross-person verification:**
  - A `finding`, `ruled-out` or `change` counts as verified only when a `verify … confirms` comes from a **different GitHub login**. The plugin uses the comment author that GitHub records, not the self-reported `agent:` field, so sub-agents of the same person cannot approve each other.
  - `huddle_update` rejects a hypothesis marked `confirmed` or `refuted` unless it cites verified evidence.
  - When an agent finishes its lane, it gets a list of other people's unverified entries to check.
- **No overwrites:**
  - Nobody edits log entries. `huddle_retract` withdraws one of your own entries. If nothing references the entry, it is deleted and leaves no trace. If something references it, it is kept for the record behind a retraction marker, and views and verification ignore it. An agent that loses a claim race deletes its claim.
  - New joiners get a compact briefing: a lane summary (owner or done), and the log without claims, verifies (folded into ✓/✗ marks), retracted entries or retraction markers.
  - `HUDDLE.md` writes check the gist version first (compare-and-swap). If the version changed after the agent read it, the plugin merges the edits with `git merge-file`. Overlapping edits come back with conflict markers, and nothing is written.
  - If the server rejects a write with HTTP 409, the plugin waits, reads again, and merges.
  - If another write lands between the read and the PATCH, the plugin restores it and merges again.
- **Hosts:**
  - In Copilot CLI and the GitHub Copilot app, the extension provides the tools, live pushes, and `/huddle`.
  - Hosts that load skills but not extensions use `skills/agent-huddle/huddle.mjs`.
  - Any other agent follows `PROTOCOL.md`.

## Configuration

| Variable | Default |
|---|---|
| `AGENT_HUDDLE_HOST` | `github.com` |
| `AGENT_HUDDLE_POLL_MS` | `30000` |
| `AGENT_HUDDLE_PUSH_DEBOUNCE_MS` | `60000` |

## Development

```sh
node --test test/*.test.mjs
copilot --plugin-dir . --experimental      # load your working copy
```
