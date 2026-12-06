// session-search-core: sidecar FTS index over opencode.db sessions.
// The source DB is opened read-only and never written. The index is fully
// derived: delete index.db and it rebuilds from source.
//
// CLI (the lever, runnable outside OpenCode):
//   node session-search-core.mjs rebuild [--force]
//   node session-search-core.mjs search "<query>" [--all] [--limit N] [--dir PATH] [--project ID]

import { DatabaseSync } from "node:sqlite"
import { mkdirSync, chmodSync, existsSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { pathToFileURL } from "node:url"

const DATA_HOME = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
const OPENCODE_DIR = join(DATA_HOME, "opencode")
const SOURCE_DB = join(OPENCODE_DIR, "opencode.db")
const INDEX_DIR = join(OPENCODE_DIR, "session-search")
const INDEX_DB = join(INDEX_DIR, "index.db")

const WINDOW = 6_000 // long messages are windowed, not truncated: nothing goes unindexed
const STRIDE = 5_500
const MAX_TOOL_INPUT = 4_000

function windows(text) {
  if (text.length <= WINDOW) return [text]
  const out = []
  for (let i = 0; ; i += STRIDE) {
    out.push(text.slice(i, i + WINDOW))
    if (i + WINDOW >= text.length) break
  }
  return out
}

// Normalise a Windows/POSIX path for case-insensitive prefix matching.
// Bare roots ("/", "c:") normalise to "" so they never match: a global
// project or a drive root must not pull in every session.
function normDir(p) {
  if (!p) return ""
  const s = String(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
  return /^[a-z]:$/.test(s) ? "" : s
}

function openSource() {
  // node:sqlite honors readOnly (verified on Node 24). query_only is a second
  // belt: even a hypothetical flag regression cannot mutate the source.
  const db = new DatabaseSync(SOURCE_DB, { readOnly: true })
  db.exec("PRAGMA query_only = ON")
  db.exec("PRAGMA busy_timeout = 5000")
  return db
}

function openIndex() {
  // 0700: the index is a plaintext copy of session content, including tool
  // inputs; keep it owner-only. secure_delete zeroes freed pages on commit,
  // so dropped sessions do not linger in the file.
  mkdirSync(INDEX_DIR, { recursive: true, mode: 0o700 })
  const idx = new DatabaseSync(INDEX_DB, { readOnly: false })
  try { chmodSync(INDEX_DB, 0o600) } catch {}
  idx.exec("PRAGMA secure_delete = ON")
  idx.exec("PRAGMA busy_timeout = 5000")
  // WAL: readers never block and never see a partial rebuild. A reader
  // active during a rebuild keeps seeing the last committed snapshot until
  // COMMIT. (A tmp-file-and-rename swap is not an option on Windows: an open
  // reader handle blocks renaming the file over it.)
  idx.exec("PRAGMA journal_mode = WAL")
  return idx
}

function tableExists(src, name) {
  return !!src.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
}

function sourceWatermark(src) {
  // Latest write across every table the index reads from.
  let w = 0
  for (const t of ["session_v2", "session", "session_message", "message", "session_part", "part"]) {
    try {
      const r = src.prepare(`SELECT MAX(time_updated) m FROM ${t}`).get()
      if (r?.m > w) w = r.m
    } catch {}
  }
  return w
}

function sessionRows(src) {
  // Both generations: session_v2 is current, session holds older rows.
  // Probe first: a future OpenCode migration may drop the legacy tables.
  const cols = "id, project_id, directory, title, time_created"
  const v2 = tableExists(src, "session_v2")
  const legacy = tableExists(src, "session")
  if (v2 && legacy) {
    return src
      .prepare(
        `SELECT ${cols} FROM session_v2
         UNION ALL
         SELECT ${cols} FROM session
         WHERE id NOT IN (SELECT id FROM session_v2)`,
      )
      .all()
  }
  if (v2) return src.prepare(`SELECT ${cols} FROM session_v2`).all()
  if (legacy) return src.prepare(`SELECT ${cols} FROM session`).all()
  return []
}

function roleRows(src) {
  // session_message carries type for both generations; fall back to old message data.
  const rows = new Map()
  if (tableExists(src, "session_message")) {
    for (const r of src.prepare("SELECT id, type FROM session_message").all()) rows.set(r.id, r.type)
  }
  if (tableExists(src, "message")) {
    for (const r of src.prepare("SELECT id, data FROM message").all()) {
      if (!rows.has(r.id)) {
        try { rows.set(r.id, JSON.parse(r.data).role ?? "message") } catch { rows.set(r.id, "message") }
      }
    }
  }
  return rows
}

function partRows(src) {
  // Old parts keep type inside data JSON; new parts have a type column.
  const old = tableExists(src, "part")
    ? src
        .prepare("SELECT session_id, message_id, data, time_created FROM part")
        .all()
        .map((r) => {
          let type = null
          try { type = JSON.parse(r.data).type } catch {}
          return { ...r, type }
        })
    : []
  const neu = tableExists(src, "session_part")
    ? src.prepare("SELECT session_id, message_id, type, data, time_created FROM session_part").all()
    : []
  return [...old, ...neu]
}

function chunkText(type, dataJson) {
  let d
  try { d = JSON.parse(dataJson) } catch { return [] }
  if (type === "text" && typeof d.text === "string" && d.text.trim()) {
    return windows(d.text.trim())
  }
  if (type === "tool") {
    const input = d.state?.input ?? d.input ?? {}
    let s
    try { s = JSON.stringify(input) } catch { return [] }
    if (!s || s === "{}") return []
    return [`[tool:${d.name ?? "?"}] ${s.slice(0, MAX_TOOL_INPUT)}`]
  }
  return [] // reasoning, step-finish, patch, etc.
}

export function rebuild({ force = false } = {}) {
  const src = openSource()
  const idx = openIndex()
  try {
    const watermark = sourceWatermark(src)
    const hasIndex = idx
      .prepare("SELECT name FROM sqlite_master WHERE name IN ('meta','chunks')")
      .all().length === 2
    if (hasIndex) {
      const meta = idx.prepare("SELECT value FROM meta WHERE key='watermark'").get()
      if (!force && meta?.value === String(watermark)) {
        return { rebuilt: false, watermark, chunks: idx.prepare("SELECT COUNT(*) c FROM chunks").get().c }
      }
    }

    const sessions = new Map(sessionRows(src).map((s) => [s.id, s]))
    const projects = new Map(
      src.prepare("SELECT id, worktree FROM project").all().map((p) => [p.id, p]),
    )
    const roles = roleRows(src)

    // IMMEDIATE takes the write lock up front: a concurrent rebuild waits
    // (busy_timeout) instead of deadlocking on a deferred-to-write upgrade.
    idx.exec("BEGIN IMMEDIATE")
    // Re-check the watermark under the lock: a concurrent process may have
    // committed the same rebuild while we waited. Then this is a no-op.
    if (!force && idx.prepare("SELECT name FROM sqlite_master WHERE name='meta'").get()) {
      const m = idx.prepare("SELECT value FROM meta WHERE key='watermark'").get()
      if (m?.value === String(watermark)) {
        idx.exec("ROLLBACK")
        return { rebuilt: false, watermark, chunks: idx.prepare("SELECT COUNT(*) c FROM chunks").get().c }
      }
    }
    idx.exec(`
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
      DROP TABLE IF EXISTS chunks;
      DROP TABLE IF EXISTS chunks_fts;
      CREATE TABLE chunks(
        id INTEGER PRIMARY KEY,
        session_id TEXT, message_id TEXT, role TEXT,
        project_id TEXT, dir_norm TEXT, wt_norm TEXT,
        time_created INTEGER, text TEXT
      );
      CREATE INDEX idx_chunks_session ON chunks(session_id);
      CREATE VIRTUAL TABLE chunks_fts USING fts5(text, content='chunks', content_rowid='id');
    `)

    const ins = idx.prepare(
      `INSERT INTO chunks(session_id, message_id, role, project_id, dir_norm, wt_norm, time_created, text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    let n = 0
    const add = (s, messageId, role, text) => {
      if (!text) return
      const proj = projects.get(s.project_id)
      ins.run(
        s.id, messageId ?? null, role, s.project_id ?? null,
        normDir(s.directory), normDir(proj?.worktree), s.time_created ?? 0, text,
      )
      n++
    }

    // Titles are the information-scent layer: cheap, high-value hits.
    for (const s of sessions.values()) {
      if (s.title?.trim()) add(s, null, "title", s.title.slice(0, 500))
    }
    const msgsWithParts = new Set()
    for (const p of partRows(src)) {
      msgsWithParts.add(p.message_id)
      const s = sessions.get(p.session_id)
      if (!s) continue // orphaned part; skip
      for (const text of chunkText(p.type, p.data)) {
        add(s, p.message_id, roles.get(p.message_id) ?? "message", text)
      }
    }
    // Compaction deletes a message's parts but the verbatim text survives in
    // the message data JSON. Index partless user/assistant messages so
    // compacted transcripts stay searchable — the recovery guarantee the
    // compaction hook advertises must be true of the index.
    const orphanDone = new Set()
    const orphan = (id, sessionId, dataJson) => {
      if (msgsWithParts.has(id) || orphanDone.has(id)) return
      const s = sessions.get(sessionId)
      if (!s) return
      const role = roles.get(id)
      if (role !== "user" && role !== "assistant") return
      let d
      try { d = JSON.parse(dataJson) } catch { return }
      if (typeof d.text === "string" && d.text.trim()) {
        for (const w of windows(d.text.trim())) add(s, id, role, w)
        orphanDone.add(id)
      }
    }
    for (const t of ["session_message", "message"]) {
      if (!tableExists(src, t)) continue
      for (const r of src.prepare(`SELECT id, session_id, data FROM ${t}`).all()) {
        orphan(r.id, r.session_id, r.data)
      }
    }

    idx.exec("INSERT INTO chunks_fts(rowid, text) SELECT id, text FROM chunks")
    idx.prepare(
      "INSERT INTO meta(key, value) VALUES ('watermark', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    ).run(String(watermark))
    idx.exec("COMMIT")
    // Truncate the WAL so rebuild frames do not linger on disk.
    try { idx.exec("PRAGMA wal_checkpoint(TRUNCATE)") } catch {}
    return { rebuilt: true, watermark, chunks: n }
  } catch (e) {
    try { idx.exec("ROLLBACK") } catch {}
    throw e
  } finally {
    src.close()
    idx.close()
  }
}

// Scope match: same project, or the session directory nests under (or contains)
// the current directory, or the session's project worktree does the same.
// Bare roots normalise to '' (see normDir) and are excluded, so a global
// project or drive root cannot match everything. Prefix matching uses substr,
// not LIKE: paths can contain '_' and '%', which LIKE would treat as wildcards.
const SCOPE_JOIN = `(
  c.project_id = :projectId
  OR (c.dir_norm != '' AND (
       c.dir_norm = :dir
       OR substr(c.dir_norm, 1, length(:dir) + 1) = :dir || '/'
       OR substr(:dir, 1, length(c.dir_norm) + 1) = c.dir_norm || '/'))
  OR (c.wt_norm != '' AND (
       c.wt_norm = :dir
       OR substr(c.wt_norm, 1, length(:dir) + 1) = :dir || '/'
       OR substr(:dir, 1, length(c.wt_norm) + 1) = c.wt_norm || '/'))
)`

function runSearch(idx, { query, scope, limit, dir, projectId }) {
  const params = {
    q: query,
    limit,
    dir: normDir(dir),
    projectId: projectId ?? "",
  }
  const all = scope === "all"
  // Scratchpad/temp sessions are noise by default; the index still holds them.
  const noise = `AND c.dir_norm NOT LIKE '%scratchpad%' AND c.dir_norm NOT LIKE '%/temp/claude/%'`
  const where = `${all ? "" : `AND ${SCOPE_JOIN}`} ${noise}`
  if (all) {
    delete params.dir
    delete params.projectId
  }
  const sql = `
    SELECT c.id AS cid, c.session_id, c.role, c.dir_norm, c.time_created, c.text,
           snippet(chunks_fts, 0, '>>>', '<<<', ' ... ', 24) AS snip,
           rank
    FROM chunks_fts
    JOIN chunks c ON c.id = chunks_fts.rowid
    WHERE chunks_fts MATCH :q ${where}
    ORDER BY rank
    LIMIT :limit`
  const terms = query.split(/\s+/).filter(Boolean).map((t) => t.replace(/"/g, ""))
  const quoted = (joiner) => terms.map((t) => `"${t}"`).join(joiner)

  // First pass honors the query as given (supports deliberate FTS5 syntax).
  // Hyphenated words parse as column filters and colons as column selectors,
  // so a syntax error falls back to quoted terms AND-joined.
  let rows
  try {
    rows = idx.prepare(sql).all(params)
  } catch {
    if (!terms.length) return []
    rows = idx.prepare(sql).all({ ...params, q: quoted(" AND ") })
  }
  // Windows can split query terms across chunks, killing implicit-AND recall.
  // If the strict pass underfills, top up with an OR pass, strict hits first.
  if (terms.length >= 2 && rows.length < limit) {
    try {
      const seen = new Set(rows.map((r) => r.cid))
      for (const r of idx.prepare(sql).all({ ...params, q: quoted(" OR ") })) {
        if (rows.length >= limit) break
        if (!seen.has(r.cid)) rows.push(r)
      }
    } catch {}
  }
  return rows
}

export function search({ query, scope = "project", limit = 10, dir = "", projectId } = {}) {
  let stale = false
  try {
    rebuild() // no-op unless the source moved
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    // Fall back to the last committed snapshot ONLY on lock contention.
    // Anything else (missing source db, schema drift, corruption) is a real
    // failure and must surface instead of silently searching a stale index.
    if (!/locked|busy/i.test(msg) || !existsSync(INDEX_DB)) throw e
    stale = true
    console.error(`[session-search] rebuild skipped (lock): ${msg}; searching last committed snapshot`)
  }
  const idx = openIndex()
  try {
    const hits = runSearch(idx, { query, scope, limit, dir, projectId })
    return {
      scope,
      dir: normDir(dir),
      stale,
      hits: hits.map((h) => ({
        sessionId: h.session_id,
        role: h.role,
        directory: h.dir_norm,
        date: new Date(h.time_created).toISOString().slice(0, 10),
        snippet: h.snip.replace(/\s+/g, " ").trim(),
      })),
    }
  } finally {
    idx.close()
  }
}

function format(r) {
  const head = `[${r.date}] (${r.role}) ${r.sessionId} @ ${r.directory || "?"}`
  return `${head}\n    ${r.snippet}`
}

// CLI
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, ...rest] = process.argv.slice(2)
  if (cmd === "rebuild") {
    console.log(JSON.stringify(rebuild({ force: rest.includes("--force") }), null, 2))
  } else if (cmd === "search") {
    // Value-taking flags consume their argument; everything else non-flag is
    // positional, so `search --limit 5 foo` queries "foo", not "5".
    const VALUE_FLAGS = new Set(["--limit", "--dir", "--project"])
    const positional = []
    const flag = (name) => {
      const i = rest.indexOf(name)
      return i >= 0 ? rest[i + 1] : undefined
    }
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]
      if (VALUE_FLAGS.has(a)) { i++; continue }
      if (!a.startsWith("--")) positional.push(a)
    }
    const query = positional[0]
    if (!query) {
      console.error('usage: session-search-core.mjs search "<query>" [--all] [--limit N] [--dir PATH] [--project ID]')
      process.exitCode = 1
    } else {
    const res = search({
      query,
      scope: rest.includes("--all") ? "all" : "project",
      limit: Number(flag("--limit") ?? 10),
      dir: flag("--dir") ?? homedir(),
      projectId: flag("--project"),
    })
    console.log(`scope=${res.scope} dir=${res.dir} hits=${res.hits.length}`)
    for (const h of res.hits) console.log(format(h) + "\n")
    }
  } else {
    console.log("usage: session-search-core.mjs rebuild [--force] | search <query> [--all] [--limit N] [--dir PATH] [--project ID]")
    process.exitCode = cmd ? 1 : 0
  }
}