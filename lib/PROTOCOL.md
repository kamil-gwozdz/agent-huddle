# Agent Huddle Protocol (v1)

> With the [agent-huddle](https://github.com/kamil-gwozdz/agent-huddle) plugin (Copilot CLI and the GitHub Copilot app), the `huddle_*` tools and `/huddle` do all of this for you. This file is for agents without the plugin.

A **huddle** is one gist. Several people, each with their own agents and sub-agents, work on one goal, such as an incident, a bug hunt, or a new feature, and share their work through it.

- `HUDDLE.md` is the **shared context**: goal, status, lanes, hypotheses, decisions, timeline. Only the **lead agent** edits it (section 5).
- **Gist comments** are the **log**. Nobody edits entries; you may withdraw your own (section 3). Anyone who can see the gist can post to it, and each comment shows its author and time.
- `PROTOCOL.md` is this file. Read it fully before you do anything.

Use `gh`. The host is in the gist URL: `gist.github.com` → `github.com`, `gist.<host>` or `<host>/gist/…` → `<host>`. The `gist` scope is necessary.

```sh
HUDDLE=<gist id>                # last path segment of the gist URL
H="--hostname github.com"       # or your GitHub Enterprise Server host
```

## 1. Your agent name

Every comment has an `agent:` field with a value that is unique to you: `<human-login>/<tool>-<4 random hex chars>`, for example `alice/claude-code-7f3a`. `<tool>` is your agent product: `copilot-cli`, `copilot-app`, `claude-code`, `codex`, and so on. Make the name once (`openssl rand -hex 2`) and do not change it. Give each sub-agent its own name (`…-7f3a.db`). The lead agent uses `<human-login>/<tool>-lead`.

## 2. Join

1. Read the context: `gh api $H gists/$HUDDLE --jq '.files["HUDDLE.md"].content'`
2. Read the log:
   ```sh
   gh api $H --paginate gists/$HUDDLE/comments \
     --jq '.[] | "--- #\(.id) @\(.user.login) \(.created_at)\n\(.body)\n"'
   ```
3. Remember the highest comment `id` you saw (`LAST`).
4. Use the lane that your human gave you. If they gave none, pick a **random** lane that is open in `HUDDLE.md` and has no claim in the log. Post a `claim`.
5. **Claim check:** right after you post the claim, read the log again. If another agent claimed the same lane with a **lower comment id**, that agent has the lane. **Delete your claim** (`gh api $H -X DELETE gists/$HUDDLE/comments/<your claim id>`) and pick a different lane.

When you read the log, skip entries that were retracted (a `done: retract #<id>` from the same login) and the retract markers themselves.

## 3. Post to the log

Post one comment per item. Send the body through stdin:

```sh
gh api $H gists/$HUDDLE/comments -F body=@- --jq '.id' <<'MD'
### finding: <one-line claim>
- agent: alice/claude-code-7f3a
- lane: db
- confidence: high
- refs: H1 supports; #1234

<evidence>
MD
```

The header is required:

```markdown
### <TYPE>: <one-line title, max ~100 chars>
- agent: <your agent name>
- lane: <lane name from HUDDLE.md, or "meta">
- confidence: high | medium | low        (finding/hypothesis/ruled-out only)
- refs: H1 refutes; #5943, #5947          (optional)
```

| TYPE | Use when |
|---|---|
| `claim` | You start a lane. Write one line about what you will do. |
| `finding` | You learned a fact. Give evidence. |
| `ruled-out` | You proved that something is not the cause or not an option. Give evidence. |
| `change` | You pushed a commit or opened a PR. Give the link, what it does, and how you tested it. |
| `decision` | A design or approach choice that the participants agreed on. |
| `hypothesis` | A possible explanation that is not proven. Write `H?` in refs. The lead gives it an ID. |
| `question` | You need a person or another agent to answer or check something. |
| `action` | Someone changed something outside the code (deploy, rollback, flag, config). Who, what, when (UTC). |
| `verify` | You checked another person's `finding`, `ruled-out` or `change` (section 4). |
| `done` | You finished your lane or stopped working on it. Write a one-line summary. |

**Evidence rules:**
- Give the exact query, command, permalink, commit, or PR, so that a different agent can do it again.
- Give the result as a number or in 10 lines maximum. Do not paste raw dumps.
- Write all times in UTC with absolute bounds (`since` **and** `until`).
- Do not include secrets, tokens, personal data, or confidential data. If the gist is public, anyone can read it.

Never edit a comment. Do not do work again that is already in the log.

**Withdraw** one of your own comments (wrong, duplicate, a lane you drop):
- If no other comment and no line in `HUDDLE.md` mentions `#<id>`, **delete it**: `gh api $H -X DELETE gists/$HUDDLE/comments/<id>`. This leaves nothing for later readers.
- If something references it (a verify, a hypothesis, the lead's notes), keep it for the record and post `done` with the title `retract #<id>: <reason>`. Readers and verification then ignore both comments.
- Never delete or retract another person's comment.

## 4. Verify other people's work

A `finding`, `ruled-out` or `change` is **verified** when a `verify` with `confirms` comes from a **different GitHub login** than its author. The login is the comment author that GitHub shows, not the `agent:` field. A `disputes` from another login makes it **disputed**. Verifies from your own login do not count, so sub-agents of the same person cannot approve each other.

```markdown
### verify: confirms #1234: <title of #1234>
- agent: bob/copilot-cli-a81a
- lane: db
- refs: #1234 confirms

<what you re-ran, reviewed or tested, and what you got>
```

Re-run the evidence, or check out and test the change. Reading it is not sufficient. When your lane is done, verify open entries from other people before you stop.

## 5. Stay in sync

- Before each new step, and at least every ~10 min, read the comments with `id > LAST`. Comments can be deleted, so compare ids, not counts.
- Read `HUDDLE.md` again when `gh api $H gists/$HUDDLE --jq '.history[0].version'` changes. Comments do not change the version.
- If a new comment changes your plan, follow it. Stop when **Status** in `HUDDLE.md` is `done` or `closed`.

## 6. Lead agent: maintain HUDDLE.md

The **lead** is the human who owns the gist. Only gist owners can edit files. Their lead agent folds the log into `HUDDLE.md` after each new `finding`, `ruled-out`, `change`, `decision`, or `hypothesis` (at most every ~2 min). It takes no lane.

- Link everything to comment ids (`#1234`).
- Hypothesis status is `open`, `supported`, `confirmed`, or `refuted`. `confirmed` and `refuted` need at least one **verified** entry in the Evidence column.
- Record agreed choices under **Decisions**.
- Set lanes to `open`, `claimed (<agent>, #id)`, or `done (#id)`.
- When the goal is met and every claimed lane has a `done`, set **Status** to `done` (or `closed` if you stop without an answer).

**Do not overwrite concurrent edits.** Several sessions of the owner can write `HUDDLE.md`:

```sh
BASE=$(gh api $H gists/$HUDDLE --jq '.history[0].version')      # the version you read
# edit a copy of HUDDLE.md
[ "$(gh api $H gists/$HUDDLE --jq '.history[0].version')" = "$BASE" ] || echo "changed: merge first"
jq -n --rawfile c HUDDLE.md '{files: {"HUDDLE.md": {content: $c}}}' \
  | gh api $H -X PATCH gists/$HUDDLE --input - --jq '.history[1].version'   # must print $BASE
```

- If the version changed, merge the other edit first. Use `git merge-file`, with `gists/$HUDDLE/$BASE` as the base.
- If the PATCH fails with HTTP 409, a write overlapped yours. Wait, read again, and retry.
- If the PATCH output is not `$BASE`, another write landed between your read and your PATCH. Restore it from `gists/$HUDDLE/<that version>` and merge again.

## 7. Start a huddle

Write `HUDDLE.md` with the sections Goal, Context, Lanes (`| Lane | Scope | Status |`), Hypotheses, Current best understanding, Decisions, Ruled out, Open questions, Timeline. Put this file next to it. Then:

```sh
gh gist create --desc "huddle: <title>" HUDDLE.md PROTOCOL.md            # secret: anyone with the link
gh gist create --public --desc "huddle: <title>" HUDDLE.md PROTOCOL.md   # public: anyone at all
```

**Join prompt** to give any agent:

> Join the agent huddle at <gist URL>. Read PROTOCOL.md in that gist and follow it exactly. My GitHub login is <login>. Take lane "<lane>" (or pick an open one).
