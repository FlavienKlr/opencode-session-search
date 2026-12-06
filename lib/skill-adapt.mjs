// Startup adaptation of the shipped SKILL.md. The file stays generic; when the
// pstack plugin is detected on this machine, the current-thread boundary
// points at pstack's `recall` instead of generic context-reading. Detection
// reads the opencode package cache (deterministic); the plugin/skill registry
// APIs were probed and proved unreliable at setup time (empty or partial).
import { readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export function detectPstack() {
  const roots = [
    process.env.XDG_CACHE_HOME && join(process.env.XDG_CACHE_HOME, "opencode", "npm"),
    join(homedir(), ".cache", "opencode", "npm"),
  ].filter(Boolean)
  for (const root of roots) {
    try {
      if (readdirSync(root).some((d) => d.startsWith("git-pstack"))) return true
    } catch {}
  }
  return false
}

// Exact-match replacements against skill/SKILL.md. If the shipped text drifts
// and a replacement misses, the generic version ships unchanged: best-effort,
// never fails the injection.
export function adaptSkill(raw, { pstack }) {
  if (!pstack) return raw
  // Normalize CRLF checkouts (core.autocrlf=true on Windows) so the
  // multi-line replacements below match regardless of line endings.
  raw = raw.replace(/\r\n/g, "\n")
  return raw
    .replace(
      "Not for catching up on the current, uncompacted work thread — that is already in context or in the working tree.",
      "Not for catching up on the current work thread — that is pstack's `recall`.",
    )
    .replace(
      "- Catching up on the current work thread → read your context, git state, and\n  working files; search only if the session was compacted (see above).",
      "- Catching up on the current work thread → pstack's `recall`, not this skill.\n- Recording decisions as you make them → pstack's `show-me-your-work`.",
    )
}