// session-search-core: sidecar FTS index over opencode.db sessions.
// The source DB is opened read-only and never written. The index is fully
// derived: delete index.db and it rebuilds from source.
//
// CLI (the lever, runnable outside OpenCode):
//   node session-search-core.mjs rebuild [--force]
//   node session-search-core.mjs search "<query>" [--all] [--limit N] [--dir PATH] [--project ID]

import { DatabaseSync } from "node:sqlite"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { pathToFileURL } from "node:url"

const OPENCODE_DIR = join(homedir(), ".local", "share", "opencode")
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
function normDir(p) {
  if (!p) return ""
  return String(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
}

function openSource() {
  // node:sqlite wants readOnly, bun:sqlite wants readonly; pass both, ignore unknowns.
  return new DatabaseSync(SOURCE_DB, { readOnly: true, readonly: true })
}

function openIndex() {
  mkdirSync(INDEX_DIR, { recursive: true })
  return new DatabaseSync(INDEX_DB, { readOnly: false, readonly: false })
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
  return src
    .prepare(
      `SELECT id, project_id, directory, title, time_created FROM session_v2
       UNION ALL
       SELECT id, project_id, directory, title, time_created FROM session
       WHERE id NOT IN (SELECT id FROM session_v2)`,
    )
    .all()
}

function roleRows(src) {
  // session_message carries type for both generations; fall back to old message data.
  const rows = new Map()
  for (const r of src.prepare("SELECT id, type FROM session_message").all()) rows.set(r.id, r.type)
  for (const r of src.prepare("SELECT id, data FROM message").all()) {
    if (!rows.has(r.id)) {
      try { rows.set(r.id, JSON.parse(r.data).role ?? "message") } catch { rows.set(r.id, "message") }
    }
  }
  return rows
}

function partRows(src) {
  // Old parts keep type inside data JSON; new parts have a type column.
  const old = src
    .prepare("SELECT session_id, message_id, data, time_created FROM part")
    .all()
    .map((r) => {
      let type = null
      try { type = JSON.parse(r.data).type } catch {}
      return { ...r, type }
    })
  const neu = src
    .prepare("SELECT session_id, message_id, type, data, time_created FROM session_part")
    .all()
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

    idx.exec("BEGIN")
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
    for (const r of src.prepare("SELECT id, session_id, data FROM session_message").all()) {
      orphan(r.id, r.session_id, r.data)
    }
    for (const r of src.prepare("SELECT id, session_id, data FROM message").all()) {
      orphan(r.id, r.session_id, r.data)
    }

    idx.exec("INSERT INTO chunks_fts(rowid, text) SELECT id, text FROM chunks")
    idx.prepare(
      "INSERT INTO meta(key, value) VALUES ('watermark', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    ).run(String(watermark))
    idx.exec("COMMIT")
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
// Bare roots ("/", "c:/") never match, so a global project can't match everything.
const SCOPE_JOIN = `(
  c.project_id = :projectId
  OR (c.dir_norm != '' AND (
       c.dir_norm = :dir OR c.dir_norm LIKE :dir || '/%' OR :dir LIKE c.dir_norm || '/%'))
  OR (c.wt_norm != '' AND c.wt_norm NOT IN ('/', 'c:/') AND (
       c.wt_norm = :dir OR c.wt_norm LIKE :dir || '/%' OR :dir LIKE c.wt_norm || '/%'))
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
  rebuild() // no-op unless the source moved
  const idx = openIndex()
  try {
    const hits = runSearch(idx, { query, scope, limit, dir, projectId })
    return {
      scope,
      dir: normDir(dir),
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
    const positional = rest.filter((a) => !a.startsWith("--"))
    const flag = (name) => {
      const i = rest.indexOf(name)
      return i >= 0 ? rest[i + 1] : undefined
    }
    const res = search({
      query: positional[0],
      scope: rest.includes("--all") ? "all" : "project",
      limit: Number(flag("--limit") ?? 10),
      dir: flag("--dir") ?? homedir(),
      projectId: flag("--project"),
    })
    console.log(`scope=${res.scope} dir=${res.dir} hits=${res.hits.length}`)
    for (const h of res.hits) console.log(format(h) + "\n")
  } else {
    console.log("usage: session-search-core.mjs rebuild [--force] | search <query> [--all] [--limit N] [--dir PATH] [--project ID]")
    process.exitCode = cmd ? 1 : 0
  }
}