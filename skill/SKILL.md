---
name: session-recall
description: Search past OpenCode session history — what was said, decided, or tried in earlier sessions. Use when the user asks about prior work ("what did we decide about X", "have we done this before", "why did we pick Y"), or when investigating a problem that may have come up before. Not for catching up on the current, uncompacted work thread — that is already in context or in the working tree.
---

# Session Recall

`session_search` full-text searches every past OpenCode session: user and
assistant messages, tool inputs, and session titles. It searches the lossless
session log through a sidecar index. It is a retrieval engine, not a summary
layer — it finds where the truth lives, it is not the truth itself.

## Using the tool

`session_search(query, scope, limit)`

- `query`: plain words work best; FTS5 syntax (`AND`/`OR`/`NEAR`/`"phrase"`)
  is also supported. Run several short queries rather than one long one. If a
  phrase returns nothing, retry with fewer, broader terms or a synonym before
  concluding the work never happened.
- `scope`: defaults to `project` (current project only). Use `all` only when
  project scope returns nothing and the work may live in another project, or
  when the user explicitly asks for a cross-project search. State in your reply
  which scope you used.
- Scratchpad and temp sessions are excluded from every search path, including
  the CLI lever below. If you genuinely need one, read its transcript directly
  through `opencode api get /api/session/<sessionID>/message`.

## Verify hits before acting on them

A hit is a pointer, not truth; snippets are context-free. Before repeating or
building on a past decision you found, read the full cited session:

```sh
opencode api get /api/session/<sessionID>/message
```

Cite session IDs and dates in your reply. When a snippet and the full session
disagree, the session wins.

## After a compaction

If this session was compacted, the summary above is a lossy stand-in for what
came before. Before re-deriving anything load-bearing (a decision, a rejected
option, a constraint stated early):

1. Search the current session's own history — `session_search` with terms from
   the question, then read the cited messages. Compaction deletes message
   parts but the verbatim text stays in the session log and in the search
   index.
2. The `opencode api get /api/session/<id>/message` call above returns the
   full stored transcript for the current session ID if you need it whole.

Do not answer from the summary alone when the answer changes what you build.

## Boundaries

- Catching up on the current work thread → read your context, git state, and
  working files; search only if the session was compacted (see above).
- This skill only reads. The session database is never written; the search
  index is a derived, rebuildable artifact.

## Lever (debugging and edge cases)

`<plugin-dir>` is your OpenCode config directory (flat layout:
`~/.config/opencode`) or `.opencode/plugins/session-search` (package
install).

```sh
node <plugin-dir>/lib/session-search-core.mjs search "<query>" [--all] [--limit N] [--dir PATH]
node <plugin-dir>/lib/session-search-core.mjs rebuild --force
```

The CLI takes any `--dir`, so it can scope to a directory the tool would not
reach. If results look stale, run `rebuild --force`.