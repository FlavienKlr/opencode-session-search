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
  **control 0/24, treatment 24/24** (per-question scoring).
- The directed recovery path (RECOVERY pointer → `session_search`) was used in
  **5/5** treatment runs across five fixture generations.

Caveats (n=1 per cell, single local model) and the full fixture-evolution
history — including four earlier fixtures where stock summaries proved *too*
faithful to beat — are in [`lib/RESULTS.md`](lib/RESULTS.md).

## Install

One command (OpenCode 2.x; needs `git` credentials for the private repo until
it goes public):

```sh
opencode plugin add github:FlavienKlr/opencode-session-search
```

That single install brings all three pieces: the `session_search` tool, the
compaction memory-preservation hook, and the `session-recall` skill — the
plugin injects the skill at startup (skipped if you already have a
`session-recall` skill on disk, and best-effort if the runtime lacks the skill
API). Verified end-to-end on OpenCode v2.4.4.

One startup adaptation: if the [pstack](https://github.com/michael-denyer/pstack-claude)
plugin is detected on your machine (its package cache exists), the injected
skill's boundary section points current-thread catch-up at pstack's `recall`
and decision-recording at its `show-me-your-work`. Detection is
filesystem-based and best-effort: pstack absent, or the skill text has drifted,
and you get the generic shipped skill unchanged. Your own on-disk `session-recall`
skill is never modified; only the injected copy is adapted.

The index lives at `$XDG_DATA_HOME/opencode/session-search/index.db`
(defaulting to `~/.local/share/opencode/session-search/index.db`). It
rebuilds automatically when the source database advances; force a
rebuild with:

```sh
node <plugin-dir>/lib/session-search-core.mjs rebuild --force
```

### Manual install (no plugin manager)

Copy the package contents into your OpenCode config directory
(`~/.config/opencode` on Linux, `%USERPROFILE%\.config\opencode` on Windows),
keeping the layout — the plugin resolves `lib/` and `skill/` relative to
itself:

```
<config>/plugins/session-search/   ← the whole package (or just plugin/ + lib/ + skill/)
```

or the flat layout:

```
plugin/session-search.ts      →  <config>/plugins/session-search.ts
lib/session-search-core.mjs   →  <config>/lib/session-search-core.mjs
skill/SKILL.md                →  <config>/skills/session-recall/SKILL.md
```

Restart OpenCode. Verify by asking the agent to search an old session, or:

```
use the session_search tool to search for any term you know appears in an old session
```

### Kill switches

- Compaction hook only: create the file
  `~/.local/share/opencode/session-search/no-compact-hook` (any content). The
  hook checks it on every compaction — no restart needed. The search tool is
  unaffected.
- Everything: `opencode plugin remove session-search`, or delete the package
  directory from your plugins folder.

## CLI lever

`<plugin-dir>` is your OpenCode config directory (flat layout) or
`.opencode/plugins/session-search` (package install).

```sh
node <plugin-dir>/lib/session-search-core.mjs search "<query>" [--all] [--limit N] [--dir PATH]
node <plugin-dir>/lib/session-search-core.mjs rebuild [--force]
```

`search` accepts any `--dir`, so it can scope to a directory the tool would
not reach. Output states the scope used.

## Evals

```sh
node lib/session-search-eval.mjs make-golden                  # once: build golden set from YOUR local history
node lib/session-search-eval.mjs eval                         # score it; exit 1 below recall@5 0.80
node lib/eval-compaction.mjs --arm both --compactions 2       # A/B harness (needs `opencode` on PATH)
```

The golden set is **machine-local and deliberately not distributed**: its
queries are derived from your own session history, so it can never ship with
the package. Until you generate one, `eval` exits 2 with instructions. Once
generated, the eval is cheap and deterministic — wire it into CI as a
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

## Limitations

Known, accepted, and deliberately not engineered around:

- **Self-matching**: the live session can match its own query terms, because
  the index includes the conversation you are in.
- **Home-directory scope matches everything**: scoping to your home directory
  pulls in unrelated sessions by construction.
- **Full rebuild, not incremental**: the index rebuilds entirely when the
  source advances. Cheap at current sizes; revisit if it isn't.
- **The index is a plaintext copy of your session content**, including tool
  inputs, so anything you pasted into a session lives in `index.db` too.
  Treat it with the same care as `opencode.db`.
- **The compaction A/B bundles two interventions** (hook prompt changes +
  recovery pointer); see the caveats in [`lib/RESULTS.md`](lib/RESULTS.md).

## Layout

```
package.json                   plugin package manifest (main → index.ts)
index.ts                       package entry (re-exports the plugin)
lib/session-search-core.mjs    index rebuild + search (FTS5, windowing, orphan-message fallback); standalone CLI
lib/skill-adapt.mjs            startup adaptation of the injected skill (pstack detection)
lib/session-search-eval.mjs    tier-2 retrieval eval + regression gate (+ make-golden)
lib/eval-compaction.mjs        tier-1 compaction A/B harness (arms, fixtures, cost metrics)
lib/RESULTS.md                 all eval results, fixture history, caveats
plugin/session-search.ts       session_search tool + compaction hook + skill injection + kill switch
skill/SKILL.md                 session-recall skill (injected by the plugin at startup)
```

## License

MIT