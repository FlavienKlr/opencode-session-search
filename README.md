# opencode-session-search

Closed-loop memory for [OpenCode](https://opencode.ai) sessions: keep the
lossless session log, index it, and guarantee a recovery path when compaction
destroys detail.

Long sessions get compacted: the transcript is replaced by a summary and the
verbatim detail is gone from context. This project adds three small pieces —
no knowledge graphs, no embedding store, no background jobs:

1. **`session_search` tool** (plugin) — full-text search over every past
   session (user/assistant messages, tool inputs, titles). The index is a
   sidecar FTS5 database built from OpenCode's `opencode.db`, opened
   **read-only**. The source database is never written; the index is derived
   and rebuildable (delete it, it rebuilds on next search).
2. **Compaction memory-preservation hook** (plugin) — fires at the one moment
   detail is destroyed. It appends instructions to the compaction prompt:
   carry decisions, rationales, and rejected alternatives forward
   near-verbatim, and end the summary with a RECOVERY section naming the
   session ID and `session_search` as the path back to the verbatim record.
3. **`session-recall` skill** — teaches the agent query discipline (short
   queries, scope rules, verify-before-acting) and what to do after a
   compaction: re-derive nothing load-bearing from a summary alone.

## Why

Compaction summaries are lossy in a way that goes beyond dropped tokens: they
paraphrase, and paraphrase destroys *answerability*. In our A/B eval, the
control's summary contained every fact under test, yet the post-compaction
agent answered UNSURE to all 24 questions because compression had stripped the
framing that connected the questions to the stored text. The treatment arm —
same session content, plus the hook — scored 24/24 by grounding answers in
verbatim text recovered through the search index. Details, tables, and honest
caveats: [`lib/RESULTS.md`](lib/RESULTS.md).

## Does it work? (short version)

- Retrieval quality on a golden set of real historical sessions:
  **recall@1 0.85, recall@5 0.92, MRR 0.88** (regression gate at 0.80).
- Compaction A/B (verbatim-fidelity fixture, 2 compaction rounds):
  **control 3/24, treatment 24/24**.
- The directed recovery path (RECOVERY pointer → `session_search`) was used in
  **5/5** treatment runs across four fixture generations.

Caveats (n=1 per cell, single local model) and the full fixture-evolution
history — including four earlier fixtures where stock summaries proved *too*
faithful to beat — are in [`lib/RESULTS.md`](lib/RESULTS.md).

## Install

Requires OpenCode 2.x (plugin API with `session.hook`) and Node 22+ with the
built-in `node:sqlite` module (developed on Node 24).

Copy files into your OpenCode config directory (`~/.config/opencode` on Linux,
`%USERPROFILE%\.config\opencode` on Windows):

```
plugin/session-search.ts      →  <config>/plugins/session-search.ts
lib/session-search-core.mjs   →  <config>/lib/session-search-core.mjs
skill/SKILL.md                →  <config>/skills/session-recall/SKILL.md
```

The plugin imports `../lib/session-search-core.mjs`, so keep that relative
layout. Restart OpenCode. Verify with:

```
session_search tool: search for any term you know appears in an old session
```

The index lives at `~/.local/share/opencode/session-search/index.db` (XDG data
dir). It rebuilds automatically when the source database advances; force a
rebuild with:

```sh
node <config>/lib/session-search-core.mjs rebuild --force
```

### Kill switches

- Compaction hook only: create the file
  `~/.local/share/opencode/session-search/no-compact-hook` (any content). The
  hook checks it on every compaction — no restart needed. The search tool is
  unaffected.
- Everything: remove the plugin file.

## CLI lever

```sh
node <config>/lib/session-search-core.mjs search "<query>" [--all] [--limit N] [--dir PATH]
node <config>/lib/session-search-core.mjs rebuild [--force]
```

`search` accepts any `--dir`, so it can scope to a directory the tool would
not reach. Output states the scope used.

## Evals

```sh
node lib/session-search-eval.mjs                              # retrieval golden set; exit 1 below recall@5 0.80
node lib/eval-compaction.mjs --arm both --compactions 2       # A/B harness (needs `opencode` on PATH)
```

The retrieval eval is cheap and deterministic — wire it into CI as a
regression gate. The A/B harness spends model calls; run it when touching the
index, the hook text, or the skill.

## Design constraints

- **Never writes to `opencode.db`.** Read-only connection, always.
- **Scope is a query parameter**: default current project, widen on ask, and
  the reply states which scope was used. Scratchpad/temp sessions excluded.
- **Additive**: this does not replace or modify any existing recall/reflect
  tooling; it is a retrieval engine underneath them.
- **Hits are pointers, not truth.** The skill instructs the agent to read the
  cited session before repeating a decision.

## Layout

```
lib/session-search-core.mjs       index rebuild + search (FTS5, windowing, orphan-message fallback); standalone CLI
lib/session-search-eval.mjs       tier-2 retrieval eval + regression gate
lib/session-search-golden.jsonl   golden questions over real sessions
lib/eval-compaction.mjs           tier-1 compaction A/B harness (arms, fixtures, cost metrics)
lib/RESULTS.md                    all eval results, fixture history, caveats
plugin/session-search.ts          session_search tool + compaction hook + kill switch
skill/SKILL.md                    session-recall skill
```