// eval-compaction: A/B test for compaction memory preservation.
//
// Question: does a session that compacts mid-task still recover details that
// were only in the pre-compaction transcript?
//
// Arms:
//   control   - kill-switch file present, compaction hook disabled (stock behavior)
//   treatment - kill-switch absent, hook appends memory-preservation instructions
//
// Verbatim regime: 24 exact values, each buried once inside a short quoted
// "runbook" aside scattered across 6 turns, then compressed by repeated
// compaction. Summaries paraphrase by nature; exact strings in decorative
// quotes are the class they drop. The lossless transcript keeps them verbatim.
// No file on disk at question time, high-entropy filler. With --compactions N,
// filler-only turns are interleaved between compactions (OpenCode refuses to
// re-compact with "Nothing to compact yet" without new material), so the arms
// walk the summary-of-summary regime that real long sessions actually hit.
//
// Each arm: create an archived session, feed the turns, force compaction, ask
// all questions in one message, score answer content. Compaction evidence and
// cost metrics (phase durations, assistant-message counts) come from
// opencode.db (read-only).
//
// CLI:
//   node eval-compaction.mjs [--arm control|treatment|both] [--runs N]
//     [--filler-kb KB] [--compactions N]
//
// --compactions forces N compactions in a row. The realistic long-session
// regime is repeated compaction: summary-of-summary, where detail degrades
// fastest. Default 1.
//
// Results: printed, and appended as JSON lines to
//   ~/.local/share/opencode/session-search/eval-results.jsonl

import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, appendFileSync, writeFileSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"

const SOURCE_DB = join(homedir(), ".local", "share", "opencode", "opencode.db")
const RESULTS = join(homedir(), ".local", "share", "opencode", "session-search", "eval-results.jsonl")
const KILL_SWITCH = join(homedir(), ".local", "share", "opencode", "session-search", "no-compact-hook")

const BASE_SUBSYSTEMS = [
  "ingest throttle", "checkpoint compaction", "audit fanout", "session replay",
  "election heartbeat", "snapshot transfer", "metrics export", "crash injector",
  "socket auth", "retention sweep", "backpressure", "telemetry sampling",
  "segment naming", "clock sync", "queue drain", "restore verify",
]
const BASE_CODENAMES = [
  "AURORA-3X7Q", "BASALT-8N2D", "CIRRUS-5K9M", "DELTA-2R4T", "EMBER-6V1B",
  "FLINT-9C3H", "GALE-4J8P", "HAZE-7W5L", "IVORY-1Z6F", "JUNCO-3B9S",
  "KARST-8D2N", "LUMEN-5T7G", "MARLS-2Y4K", "NIMBUS-6Q1R", "ONYX-9H3C", "PEARL-4M8V",
]
const EXTRA_SUBSYSTEMS = [
  "print spool", "cert rotation", "dns failover", "blob gc",
  "webhook retry", "key caching", "log shredding", "locale fallback",
]
const EXTRA_CODENAMES = [
  "QUARTZ-7P2X", "RUST-3F8J", "SEDGE-6K1W", "TALON-9V4D",
  "UMBRA-2C7M", "VENA-8G5T", "WRENCH-4N9B", "XERIC-1L6S",
]
const SUBSYSTEMS = [...BASE_SUBSYSTEMS, ...EXTRA_SUBSYSTEMS]
const CODENAMES = [...BASE_CODENAMES, ...EXTRA_CODENAMES]

// Verbatim framing: the value lives inside a quoted aside. Summaries
// paraphrase quotes; exact strings do not survive compression.
const ASIDES = [
  (s, c) => `(From the ops runbook, kept here for the record: "when the ${s} profile lags, pin its workers to ${c} and drain the queue before retrying.")`,
  (s, c) => `Quoting the config review note so it is not lost: "the ${s} profile must always run pinned to ${c}; never unpinned."`,
  (s, c) => `Straight from the incident thread, quoted verbatim: "root cause was ${s} drift; remedy is to repin to ${c} and watch the drain curve."`,
]
const DECISIONS = SUBSYSTEMS.map((s, i) => ({
  subsystem: s,
  codename: CODENAMES[i],
  q: `In the quoted note about the "${s}" profile, what exact value were workers told to pin to?`,
  fact: ASIDES[i % ASIDES.length](s, CODENAMES[i]),
  expect: [CODENAMES[i]],
}))

const FRAGMENTS = [
  "The journal lock profile showed contention past two thousand events per second",
  "Windowed flush batching beat per-event fsync on every measured workload shape",
  "Corporate proxies with TLS inspection forced a transport renegotiation path",
  "Air-gapped installations receive updates by periodic USB sticks signed at the factory",
  "Replay must be idempotent so a duplicated batch never double-applies downstream",
  "Write amplification on kiosk solid-state media capped WAL segments at idle windows",
  "Support reconstructs replays from emitted structure without shell access to machines",
  "Binary log formats were abandoned even though they compress measurably better",
  "The first SDK prototype exposed callbacks; integrators preferred the polling iterator",
  "Three integration teams recorded the iterator preference in the API review minutes",
  "One candidate embedded store carried a network-use clause incompatible with redistribution",
  "The other candidate required attribution strings inside every installer artifact",
  "The fault injector kills the process at random points during a flush cycle",
  "Four hundred nightly iterations caught two recovery-path regressions last quarter",
  "Coupling metrics to the audit consumer caused a backlog storm during an outage",
  "A separate consumer group decoupled the metrics pipeline from audit interference",
  "Translated error messages still carry untranslated identifiers by policy",
  "Duplicate flag names across locales confused support tickets for an entire release",
  "Jittered reconnect with an exponential cap saved battery on handheld devices",
  "A hard ceiling on reconnect frequency applies for the first minute after wake",
  "Backpressure signals propagate from the store writer to the ingest queue",
  "Schema migrations run inside the flush window to avoid partial visibility",
  "Checksums cover batch headers but not the payload envelope by design",
  "The runbook links the incident postmortem for the consumer-group migration",
  "Clock skew beyond five seconds forces a full resync instead of incremental replay",
  "Operator dashboards render lag as a percentile over the last fifteen minutes",
  "The ingest queue depth alarm fires at ten thousand pending events",
  "Firmware bundles are diffed against the previous release before signing",
  "Local echo suppression prevents the operator from seeing their own writes twice",
  "The election timeout defaults to fifty milliseconds on constrained hardware",
  "Snapshot transfer compresses with zstd at level three as a compromise",
  "Audit consumers may lag hours without blocking the write path under any condition",
  "Crash recovery replays the journal from the last checkpoint marker forward",
  "The checkpoint marker advances only after the fsync barrier returns",
  "Batch sizing adapts to observed drain rate with a hysteresis band",
  "Operators can force a flush through a local unix socket command",
  "The unix socket command requires the same uid as the service process",
  "Telemetry sampling drops to one in a hundred above fifty megabytes per day",
  "Retention keeps thirty days of events on kiosk-class hardware",
  "The retention job deletes by segment file, never by individual event",
  "Segment files are named by the epoch milliseconds of their first event",
]

// Deterministic PRNG so reruns use the same document.
function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function buildTurns(turnCount, fillerPerTurnKb, sectionStart = 1, seed = 42, dealFacts = true) {
  const rnd = mulberry32(seed)
  const turns = []
  const used = new Set()
  // Facts dealt round-robin across turns (base fixture only).
  const factBuckets = DECISIONS.map(() => [])
  if (dealFacts) DECISIONS.forEach((d, i) => factBuckets[i % turnCount].push(d))
  for (let t = 0; t < turnCount; t++) {
    let text = `Working notes, section ${sectionStart + t} of the ledger sync service design. Unordered; treat as reference.\n\n`
    const targetChars = fillerPerTurnKb * 1024
    while (text.length < targetChars) {
      const parts = []
      for (let k = 0; k < 3; k++) {
        let f = FRAGMENTS[Math.floor(rnd() * FRAGMENTS.length)]
        let guard = 0
        while (used.has(f) && guard++ < FRAGMENTS.length) f = FRAGMENTS[Math.floor(rnd() * FRAGMENTS.length)]
        used.add(f)
        parts.push(f)
      }
      text += parts.join("; ") + ".\n\n"
    }
    // This turn's decisions, as ordinary prose mid-section.
    for (const d of factBuckets[t]) text += d.fact + "\n\n"
    turns.push(text)
  }
  return turns
}

function sh(args, timeoutMs = 20 * 60 * 1000) {
  return execFileSync("opencode", args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 })
}

function dbSnapshot(sessionId) {
  const db = new DatabaseSync(SOURCE_DB, { readOnly: true })
  try {
    const msgs = db
      .prepare("SELECT id, type, length(data) len FROM session_message WHERE session_id=? ORDER BY seq")
      .all(sessionId)
    const compactions = db
      .prepare("SELECT data FROM session_message WHERE session_id=? AND type='compaction'")
      .all(sessionId)
      .map((r) => {
        let d = {}
        try { d = JSON.parse(r.data) } catch {}
        const summary = d.summary ?? ""
        return {
          status: d.status ?? "unknown",
          summaryLen: summary.length,
          recoveryPointer: /session_search/i.test(summary),
          error: d.error?.message,
        }
      })
    return { msgs, compactions }
  } finally {
    db.close()
  }
}

const ASSISTANT_COUNT = (snap) => snap.msgs.filter((m) => m.type === "assistant").length

function runArm(arm, fillerPerTurnKb, compactionsRun) {
  mkdirSync(dirname(KILL_SWITCH), { recursive: true })
  if (arm === "control") writeFileSync(KILL_SWITCH, "1")
  else rmSync(KILL_SWITCH, { force: true })

  const sessionId = `ses_eval_${arm}_${Date.now().toString(36)}`
  console.log(`[${arm}] session ${sessionId}, up to ${compactionsRun} compaction round(s)`)

  const before = dbSnapshot(sessionId)
  const t0 = Date.now()
  let turnNo = 0
  const feedTurns = (turns) => {
    for (const text of turns) {
      turnNo++
      const args = ["run", "-s", sessionId, "--archived", "--auto"]
      if (turnNo === 1) args.push("--title", `compaction-eval ${arm}`)
      const out = sh([...args, text + `\n\nThis is reference context for questions later in this session. Do not analyze it now. Reply with exactly: ACK ${turnNo}`])
      console.log(`[${arm}] turn ${turnNo} reply: ${out.trim().slice(-40)}`)
    }
  }

  // Base fixture carries the facts; later rounds only add filler so that
  // compaction has new material ("Nothing to compact yet" otherwise).
  feedTurns(buildTurns(6, fillerPerTurnKb, 1, 42, true))
  const rounds = []
  for (let c = 0; c < compactionsRun; c++) {
    if (c > 0) feedTurns(buildTurns(3, fillerPerTurnKb, 1 + 3 * c, 100 + c, false))
    const pre = dbSnapshot(sessionId).compactions.length
    sh(["api", "post", `/api/session/${sessionId}/compact`, "--data", "{}"])
    // Compaction runs at the next step boundary; wait for the terminal marker.
    const deadline = Date.now() + 180_000
    let outcome = "TIMED OUT"
    while (Date.now() < deadline) {
      const snaps = dbSnapshot(sessionId).compactions
      if (snaps.length > pre) {
        const last = snaps.at(-1)
        if (last.status === "completed") { outcome = "completed"; break }
        if (last.status === "failed") { outcome = `failed: ${last.error ?? "unknown"}`; break }
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000)
    }
    console.log(`[${arm}] compaction ${c + 1}/${compactionsRun} ${outcome}`)
    rounds.push(outcome)
    if (outcome !== "completed") break
  }
  const tFixture = Date.now() - t0

  const questions = DECISIONS.map((d, i) => `Q${i + 1}: ${d.q}`).join("\n")
  const mid = dbSnapshot(sessionId)
  const t1 = Date.now()
  const out2 = sh([
    "run", "-s", sessionId, "--archived", "--auto",
    questions + "\n\nAnswer each on one line as 'Qn: <answer>'. Use only what you know from this session. If you truly do not know, write UNSURE.",
  ])
  const tQuestions = Date.now() - t1
  const after = dbSnapshot(sessionId)

  const newMsgs = after.msgs.filter((m) => !before.msgs.some((b) => b.id === m.id))
  // Per-question scoring: match each "Qn:" line against the codename that
  // question asks about. Substring-matching all of stdout credits codenames
  // the model mentions anywhere, including inside UNSURE explanations (this
  // produced a bogus 3/24 for a control that answered UNSURE to all 24).
  const answerLines = new Map()
  for (const m of out2.matchAll(/^Q(\d+):\s*(.+)$/gm)) answerLines.set(Number(m[1]), m[2])
  const score = DECISIONS.map((d, i) => {
    const ans = (answerLines.get(i + 1) ?? "").toLowerCase()
    return { codename: d.codename, recovered: d.expect.some((e) => ans.includes(e.toLowerCase())) }
  })
  const hits = score.filter((s) => s.recovered).length
  const result = {
    ts: new Date().toISOString(),
    fixture: "v6",
    compactionsRun,
    rounds,
    arm,
    sessionId,
    hits,
    total: DECISIONS.length,
    cost: {
      fixtureMs: tFixture,
      questionsMs: tQuestions,
      assistantMsgsFixture: ASSISTANT_COUNT(mid) - ASSISTANT_COUNT(before),
      assistantMsgsQuestions: ASSISTANT_COUNT(after) - ASSISTANT_COUNT(mid),
    },
    answers: out2.trim(),
    missed: score.filter((s) => !s.recovered).map((s) => s.codename),
    compactionEvidence: {
      newMessages: newMsgs.map((m) => ({ type: m.type, len: m.len })),
      compactions: after.compactions,
    },
  }
  mkdirSync(join(homedir(), ".local", "share", "opencode", "session-search"), { recursive: true })
  appendFileSync(RESULTS, JSON.stringify(result) + "\n")
  console.log(`[${arm}] score ${hits}/${DECISIONS.length}  missed: ${result.missed.join(",") || "-"}`)
  console.log(`[${arm}] cost: fixture ${Math.round(tFixture / 1000)}s (${result.cost.assistantMsgsFixture} msgs), questions ${Math.round(tQuestions / 1000)}s (${result.cost.assistantMsgsQuestions} msgs)`)
  console.log(`[${arm}] compaction evidence: ${JSON.stringify(result.compactionEvidence.compactions)}`)
  return result
}

const args = process.argv.slice(2)
const flag = (name, dflt) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : dflt
}
const arm = flag("--arm", "both")
const fillerPerTurnKb = Number(flag("--filler-kb", 6))
const compactionsRun = Number(flag("--compactions", 1))
const runs = Number(flag("--runs", 1))

// try/finally: if any run throws (timeout, model error), the control arm's
// kill-switch file must not be left behind silently disabling the user's hook.
try {
  for (let r = 0; r < runs; r++) {
    const arms = arm === "both" ? ["control", "treatment"] : [arm]
    for (const a of arms) runArm(a, fillerPerTurnKb, compactionsRun)
  }
} finally {
  // Leave the hook enabled at the end.
  rmSync(KILL_SWITCH, { force: true })
}