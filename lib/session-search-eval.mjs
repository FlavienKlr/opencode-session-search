// session-search-eval: measures retrieval quality of the sidecar index.
//
// Golden set: lines of {query, sessionId, dir}. The generator samples real
// sessions from the index and derives queries from their middle chunks, so
// every entry has a known-correct answer by construction.
//
// CLI:
//   node session-search-eval.mjs make-golden [N]     # write golden.jsonl
//   node session-search-eval.mjs eval [K]            # score golden.jsonl (K = miss-list depth, default 5)
//
// Reports recall@1/@3/@5 and MRR. Exit code 1 if recall@5 < 0.8 (regression gate).
// Note: golden queries are derived lexically from the target chunk, so this
// measures lexical self-retrieval, not semantic recall of paraphrased queries.

import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { homedir } from "node:os"
import { DatabaseSync } from "node:sqlite"
import { search } from "./session-search-core.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const GOLDEN = join(HERE, "session-search-golden.jsonl")

const STOP = new Set("the a an and or but of to in is are was were be been being this that these those it its as at by for on with not no if then than from we you i they he she them us our your my their what which when where how all any some can could would should will just about into over after before between out up down more most other such only own same so too very".split(" "))

function words(text) {
  return text.toLowerCase().match(/[a-z0-9_]{4,}/g) ?? []
}

// Pick 3 query words from the middle third of a chunk: distinctive enough to
// have a known source, generic enough to be a realistic retrieval problem.
function deriveQuery(text) {
  const mid = text.slice(Math.floor(text.length / 3), Math.floor((2 * text.length) / 3))
  const freq = new Map()
  for (const w of words(mid)) {
    if (STOP.has(w)) continue
    freq.set(w, (freq.get(w) ?? 0) + 1)
  }
  // Prefer rare words within the chunk, keep document order for readability.
  const ranked = [...freq.entries()].sort((a, b) => a[1] - b[1] || b[0].length - a[0].length)
  return ranked.slice(0, 3).map(([w]) => w).join(" ")
}

function makeGolden(n) {
  const idx = openIndexRo()
  try {
    // Candidate sessions: real work only (noise filter mirrors the search path),
    // with at least one substantial text chunk.
    const sessions = idx
      .prepare(
        `SELECT session_id, dir_norm, COUNT(*) c FROM chunks
         WHERE role IN ('user','assistant') AND length(text) > 400
           AND dir_norm NOT LIKE '%scratchpad%' AND dir_norm NOT LIKE '%/temp/claude/%'
         GROUP BY session_id, dir_norm HAVING c >= 3
         ORDER BY c DESC`,
      )
      .all()
    // Spread the sample across directories: at most 2 sessions per directory.
    const perDir = new Map()
    const picked = []
    for (const s of sessions) {
      if ((perDir.get(s.dir_norm) ?? 0) >= 2) continue
      perDir.set(s.dir_norm, (perDir.get(s.dir_norm) ?? 0) + 1)
      picked.push(s)
      if (picked.length >= n) break
    }

    const rows = []
    for (const s of picked) {
      const chunk = idx
        .prepare(
          `SELECT text FROM chunks WHERE session_id=? AND role IN ('user','assistant') AND length(text) > 400
           ORDER BY length(text) DESC LIMIT 1`,
        )
        .get(s.session_id)
      const query = deriveQuery(chunk.text)
      if (query) rows.push({ query, sessionId: s.session_id, dir: s.dir_norm })
    }
    writeFileSync(GOLDEN, rows.map((r) => JSON.stringify(r)).join("\n") + "\n")
    console.log(`wrote ${rows.length} golden entries to ${GOLDEN}`)
  } finally {
    idx.close()
  }
}

// Read-only handle on the index; duplicated here to avoid widening core's API.
function openIndexRo() {
  return new DatabaseSync(indexDbPath(), { readOnly: true })
}
function indexDbPath() {
  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(dataHome, "opencode", "session-search", "index.db")
}

function evalGolden(k) {
  if (!existsSync(GOLDEN)) {
    console.error(
      "no golden set found. It is machine-local by design (derived from your own sessions) and is not distributed.\n" +
        "Build yours from local history: node session-search-eval.mjs make-golden [N]",
    )
    process.exitCode = 2
    return
  }
  const rows = readFileSync(GOLDEN, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))

  let r1 = 0, r3 = 0, r5 = 0, mrr = 0
  const misses = []
  // Always fetch at least 5 results so recall@5 is well defined even when a
  // smaller K is requested; K only sets the reported depth of the miss list.
  const limit = Math.max(k, 5)
  for (const g of rows) {
    const res = search({ query: g.query, scope: "project", limit, dir: g.dir })
    const rank = res.hits.findIndex((h) => h.sessionId === g.sessionId) + 1
    if (rank === 1) r1++
    if (rank > 0 && rank <= 3) r3++
    if (rank > 0 && rank <= 5) r5++
    if (rank > 0) mrr += 1 / rank
    else misses.push(g)
  }
  const n = rows.length
  const fmt = (x) => (x / n).toFixed(2)
  console.log(`golden entries: ${n}`)
  console.log(`recall@1: ${fmt(r1)}  recall@3: ${fmt(r3)}  recall@${k}: ${fmt(r5)}  MRR: ${(mrr / n).toFixed(2)}`)
  if (misses.length) {
    console.log(`\nmisses (expected session not in top ${k}):`)
    for (const m of misses) console.log(`  "${m.query}" -> expected ${m.sessionId} @ ${m.dir}`)
  }
  if (r5 / n < 0.8) {
    console.log("\nFAIL: recall@5 below 0.80 regression gate")
    process.exitCode = 1
  }
}

const [cmd, arg] = process.argv.slice(2)
if (cmd === "make-golden") makeGolden(Number(arg) || 20)
else if (cmd === "eval") evalGolden(Number(arg) || 5)
else console.log("usage: session-search-eval.mjs make-golden [N] | eval [K]")