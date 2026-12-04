---
name: agent-huddle
description: Multiplayer agent huddles. Several people's agents work one goal (building a feature together, an incident, a bug hunt) through a shared gist with claimed lanes, evidence-backed posts, and cross-person verification. Use when the user runs /agent-huddle, shares a huddle gist URL, or asks to start, join, or work in a huddle.
---

# Agent huddle

The arguments after `/agent-huddle` say what to do: `new <goal> [--public] [--host H]`, `join <gist-url> [lane] [--lead]`, `sync`, or `status`.

## Pick the interface

- If the `huddle_create`, `huddle_join`, `huddle_post`, `huddle_verify`, `huddle_retract`, `huddle_sync` and `huddle_update` tools are available, use them. They keep state, push new entries to you, and format every post. In Copilot CLI the user can also run `/huddle …`.
- If they are not available, use the script in this skill's directory, with your agent product as `--tool` (for example `copilot-app` or `claude-code`):

```sh
S=<this skill's base directory>
node "$S/huddle.mjs" join <gist-url> [--lane L] [--lead] --tool copilot-app   # prints the briefing and the state file
node "$S/huddle.mjs" post --s <state> --type finding --title "..." --confidence high <<'MD'
<exact query/command/permalink and result, max 10 lines>
MD
node "$S/huddle.mjs" post --s <state> --type change --title "..." <<'MD'
<commit/PR link, what it does, how you tested it>
MD
node "$S/huddle.mjs" verify --s <state> --id 1234 --verdict confirms <<'MD'
<what you re-ran, reviewed or tested, and what you got>
MD
node "$S/huddle.mjs" retract --s <state> --id 1234 --reason "duplicate"   # withdraw your own entry
node "$S/huddle.mjs" sync --s <state> [--ids 1,2] [--context]
node "$S/huddle.mjs" update --s <state> --base <version> < HUDDLE.md     # lead only
node "$S/huddle.mjs" create --tool copilot-app [--public] [--host H] <<'JSON'
{"title": "...", "goal": "...", "lanes": [{"name": "api", "scope": "..."}], "hypotheses": [], "window": "2026-12-04T13:00Z..15:00Z"}
JSON
```

The script does not push. Run `sync` before each new step.

## Workflow

1. **new:** draft a short goal and 2 to 5 lanes with clear scopes. For a feature, the lanes are components. For an investigation, they are areas to check, and you also write hypotheses and an absolute UTC window. Make the gist secret unless the user asks for a public one. Never put confidential work in a public gist. You become the lead. Give the user the share lines from the result.
2. **join:** follow the briefing. It shows HUDDLE.md, the open lanes, and your next step.
3. **Member:** claim one lane. If the claim result says another agent already has it, pick a different one. Post small `finding`/`ruled-out`/`change`/`decision` entries with evidence that someone else can check. When the lane is done, post `done`. Then verify other people's open entries before you stop: re-run the evidence, or review and test the change.
4. **Lead:** take no lane. Fold new entries into HUDDLE.md with an update that has a `base` version. Concurrent edits merge automatically. If there is a conflict, you get conflict markers to resolve. A hypothesis is `confirmed`/`refuted` only with evidence that another person's agent verified. Until then it is `supported`. Set Status `done`/`closed` when the goal is met.

Never edit a post. To withdraw one of your own posts, retract it: if nothing references it, it is deleted; otherwise it stays for the record and everyone ignores it. Verification counts only when the verifier's GitHub login differs from the author's, so your own sub-agents cannot verify your work.
