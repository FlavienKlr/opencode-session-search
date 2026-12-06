import type { Plugin } from "@opencode/plugin"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { search } from "../lib/session-search-core.mjs"
import { detectPstack, adaptSkill } from "../lib/skill-adapt.mjs"

// Compaction kill switch: create this file to disable the memory-preservation
// hook without restarting the server (the A/B harness toggles it per run).
const HOOK_KILL_SWITCH = join(
  process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
  "opencode", "session-search", "no-compact-hook",
)

// opencode 2.x plugin: exposes `session_search`, a full-text search over all
// past OpenCode sessions. The index is a sidecar FTS5 database over the
// read-only opencode.db (see ../lib/session-search-core.mjs). Scope defaults
// to the current project; pass scope="all" to search every project.

const plugin: Plugin = {
  id: "session-search",
  setup: async (ctx) => {
    const dir = ctx.location.directory
    const projectId = ctx.location.project?.id
    console.log(`[session-search] loaded for ${dir} (project ${projectId})`)

    // Memory preservation at the only moment detail is destroyed: compaction.
    // Appended to the compaction prompt so the summary carries decisions
    // forward and tells the post-compaction agent the recovery path exists.
    try {
      await ctx.session.hook("compaction", async (event: any) => {
        if (existsSync(HOOK_KILL_SWITCH)) return
        event.system.push({
          type: "text",
          text:
            "MEMORY PRESERVATION. Before summarizing: (1) List every decision, " +
            "chosen option with its rationale, rejected alternative, and constraint " +
            "stated in this conversation, and carry each forward near-verbatim with " +
            "its reason. These must survive compression. (2) End the summary with a " +
            "RECOVERY section reading: \"The verbatim transcript of this session " +
            `(id: ${event.sessionID}) remains in OpenCode's session store and is ` +
            "full-text searchable with the session_search tool. Before acting on any " +
            "load-bearing detail, verify it against the transcript; do not re-derive " +
            "decisions from the summary alone.\"",
        })
      })
      console.log("[session-search] compaction memory-preservation hook registered")
    } catch (e) {
      // Older runtime without session hooks: the search tool still works.
      console.log(`[session-search] compaction hook unavailable: ${e instanceof Error ? e.message : e}`)
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "session_search",
        description:
          "Full-text search over past OpenCode sessions (user/assistant messages, tool inputs, session titles). " +
          "Use to recall what was decided, tried, or said in earlier work. Results include session IDs, dates, and " +
          "matched snippets. Default scope is the current project; use scope='all' to include every project " +
          "(state in your reply that you widened the scope).",
        input: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Search terms. Plain words work best; FTS5 syntax (AND/OR/NEAR/\"phrase\") is supported.",
            },
            scope: {
              type: "string",
              enum: ["project", "all"],
              description: "Default 'project' limits to the current project. 'all' searches every session.",
            },
            limit: {
              type: "integer",
              description: "Max results (default 10).",
            },
          },
          required: ["query"],
          additionalProperties: false,
        },
        execute: async (input: any) => {
          const query = String(input?.query ?? "").trim()
          if (!query) return { content: "Empty query." }
          try {
            const res = search({
              query,
              scope: input?.scope === "all" ? "all" : "project",
              limit: Math.min(Math.max(Number(input?.limit) || 10, 1), 50),
              dir,
              projectId,
            })
            if (!res.hits.length) {
              return {
                content:
                  `No matches (scope=${res.scope}, dir=${res.dir}). ` +
                  `Try fewer/broader terms, or scope='all' if the work may live in another project.`,
              }
            }
            const lines = res.hits.map((h, i) => {
              return `[${i + 1}] ${h.date} (${h.role}) ${h.sessionId} @ ${h.directory || "?"}\n    ${h.snippet}`
            })
            const head =
              `scope=${res.scope} dir=${res.dir} — ${res.hits.length} hit(s):` +
              (res.stale ? "\n\nWARNING: the index may be stale (rebuild skipped due to a lock)." : "")
            return {
              content:
                `${head}\n\n` + lines.join("\n\n") +
                "\n\nUse the session ID with OpenCode session tools to read the full conversation.",
            }
          } catch (e) {
            return { content: `session_search failed: ${e instanceof Error ? e.message : String(e)}` }
          }
        },
      })
    })

    // Best-effort skill injection: one plugin install brings the tool and its
    // usage discipline. Skipped when a session-recall skill is already
    // discovered on disk, or when the runtime lacks the skill API.
    try {
      const skillCtx: any = (ctx as any).skill ?? (ctx as any).skills
      if (skillCtx?.transform) {
        const skillPath = fileURLToPath(new URL("../skill/SKILL.md", import.meta.url))
        const raw = adaptSkill(readFileSync(skillPath, "utf8"), { pstack: detectPstack() })
        const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
        const body = fm ? raw.slice(fm[0].length) : raw
        const name = fm?.[1].match(/^name:\s*(.+)$/m)?.[1]?.trim() || "session-recall"
        const description = fm?.[1].match(/^description:\s*(.+)$/m)?.[1]?.trim() || ""
        await skillCtx.transform((editor: any) => {
          if (editor.get?.(name)) return
          editor.add({ id: name, name, description, path: skillPath, content: body })
        })
        console.log(`[session-search] skill injection attempted: ${name}`)
      }
    } catch (e) {
      console.log(`[session-search] skill injection unavailable: ${e instanceof Error ? e.message : e}`)
    }
  },
}

export default plugin