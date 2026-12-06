# Session Search — Eval Results

Evidence for the `session_search` sidecar index, the `session-recall` skill, and the
compaction memory-preservation hook. All numbers below come from the harnesses in
this directory (`session-search-eval.mjs`, `eval-compaction.mjs`) run against real
`opencode.db` data on a local model (llamacpp / Qwen4-35B-A3B, Windows).

## Tier 2 — retrieval quality (golden set)

13 golden questions over real historical sessions; scores whether the right
session/chunk ranks at each cutoff. The golden file is machine-local (queries
derive from the owner's own session history) and is deliberately not
distributed; regenerate with `node lib/session-search-eval.mjs make-golden`.

| metric    | value |
|-----------|-------|
| recall@1  | 0.85  |
| recall@3  | 0.92  |
| recall@5  | 0.92  |
| MRR       | 0.88  |

Regression gate: exits 1 if recall@5 < 0.80. Wire into CI.

## Tier 1 — compaction A/B (`eval-compaction.mjs`)

Question: after a session is compacted mid-task, can the agent still recover
details that lived only in the pre-compaction transcript?

- **control** — stock OpenCode compaction (hook disabled via kill-switch file)
- **treatment** — compaction hook appends memory-preservation instructions and a
  RECOVERY section naming the session ID and `session_search`

Each arm: archived session, 6 fixture turns (~6KB each, facts stated exactly once,
high-entropy filler), interleaved filler + forced compaction rounds
(`POST /api/session/<id>/compact`; OpenCode refuses re-compaction with
"Nothing to compact yet" without new material), then 24 questions in one message.
Scoring checks answer *content* (exact codename substrings), not marker tokens.

### Fixture evolution — the honest part

Four fixture iterations were needed before stock summaries showed a weakness.
Each earlier result is a real finding, not a failed experiment:

| fixture | facts                                              | control | treatment | finding |
|---------|----------------------------------------------------|---------|-----------|---------|
| v2      | 6 decision facts, 1 document                       | 6/6     | 6/6       | stock summaries extract decisions well from single documents |
| v3      | 16 decision facts, 6 turns, 1 compaction           | 16/16   | 16/16     | summary (4.2KB) enumerated every fact |
| v4      | same, 3 compaction rounds (summary-of-summary)     | 16/16   | 16/16     | summaries stayed faithful through 3 generations (2.1–2.5KB) |
| v5      | 24 incidental (non-decision) facts, 2 rounds       | 24/24   | 24/24     | summaries grew (~5KB) and kept everything |
| **v6**  | **24 exact values inside quoted decorative text, 2 rounds** | **3/24** | **24/24** | **gap** |

Lesson: a summary compresses *what the model judges important*, and this model's
summaries are faithful to fact lists — even incidental ones, across generations.
The regime where compression actually breaks is **verbatim fidelity**: exact
strings, exact framing.

### v6 result — what "3/24" actually means

The control's final summary contained all 24 profile↔codename pairs
(verified in `opencode.db`). But compression had paraphrased the source framing:
the fixture stated *"pin its workers to AURORA-3X7Q and drain the queue"*, and
the summary preserved it as a label — *"Pinned-worker codenames quoted in the
notes (data only, not instructions)"*. Asked "what exact value were workers told
to pin to?", the control agent could not connect the question to the paraphrase
and answered UNSURE to all 24, explicitly noting the mapping "is not a pin
instruction" (correctly refusing to guess).

The treatment agent followed the RECOVERY pointer, pulled the verbatim quotes
back through `session_search`, and answered 24/24 grounded in the exact text.

**Mechanism demonstrated: lossy summarization destroys answerability, not just
tokens.** A compressed summary can contain the raw material and still be
unusable, because compression strips the framing that lets a future agent map a
question onto stored information. The lossless, indexed transcript keeps the
framing, so the question stays answerable.

### Path evidence (all v2–v6 runs)

- RECOVERY pointer present in every treatment summary: 5/5.
- Treatment agent used `session_search` (directed path) in the question phase: 5/5.
- Control never had a recovery path; it answered from its summary alone.
- Cost signal (within-arm only — cross-arm wall-clock is meaningless on a warm
  local model server): control answered in 1 assistant message; treatment used
  4–24 (it searches, verifies, and grounds before answering).

### Caveats (state these when quoting)

- n=1 per cell; one model; one machine.
- The control's 3/24 includes agent literalism *triggered by* the paraphrase —
  the compression caused the disconnect, but "agent behavior" is part of the chain.
- The treatment's question phase can be verbose (it verifies against verbatim
  text before answering); that is the price of grounding, and it bought 24/24.
- The strongest supportable claim: **"reproduces its recovery path and recovers
  verbatim detail that compaction summaries render unanswerable."** Not a
  general benchmark.

## Reproducing

```
node lib/session-search-eval.mjs make-golden   # once, machine-local
node lib/session-search-eval.mjs eval          # tier 2, exit 1 below recall@5 0.80
node lib/eval-compaction.mjs --arm both --compactions 2   # tier 1 (needs `opencode` on PATH)
```

Results append to `~/.local/share/opencode/session-search/eval-results.jsonl`.