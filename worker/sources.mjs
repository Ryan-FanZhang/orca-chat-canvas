// Where sessions come from, per agent, with an mtime cache. Each source yields transcripts in
// the shape buildGraph takes: { agent, sessionId, cwd, branch, customTitle, firstTs, lastTs,
// forkedFromSession, entries }.

import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { defaultProjectsDir, listTranscriptFiles, parseTranscript } from './transcripts.mjs'
import { defaultCopilotDir, parseCopilotSession } from './copilot.mjs'

export const AGENTS = {
  claude: { label: 'Claude Code', resume: (id) => `claude --resume ${id}` },
  copilot: { label: 'Copilot', resume: (id) => `copilot --resume ${id}` }
}

const cache = new Map() // key -> { sig, parsed }

async function cached(key, files, parse) {
  const stats = await Promise.all(files.map((f) => stat(f).then((s) => `${s.mtimeMs}:${s.size}`, () => 'missing')))
  const sig = stats.join('|')
  const hit = cache.get(key)
  if (hit && hit.sig === sig) return hit.parsed
  const parsed = await parse()
  cache.set(key, { sig, parsed })
  return parsed
}

async function loadClaude(dir) {
  const out = []
  for (const f of await listTranscriptFiles(dir)) {
    try {
      out.push(await cached(f, [f], async () => parseTranscript(await readFile(f, 'utf8'), f)))
    } catch {}
  }
  return out
}

async function loadCopilot(dir) {
  let names
  try {
    names = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const d of names) {
    if (!d.isDirectory()) continue
    const events = path.join(dir, d.name, 'events.jsonl')
    const yaml = path.join(dir, d.name, 'workspace.yaml')
    try {
      out.push(
        await cached(events, [events, yaml], async () => {
          const text = await readFile(events, 'utf8') // throws when the session has no events yet
          const meta = await readFile(yaml, 'utf8').catch(() => '')
          return parseCopilotSession(text, events, meta)
        })
      )
    } catch {}
  }
  return out
}

/**
 * Loads every agent's sessions that have at least one prompt.
 * @param {{ claude?: string, copilot?: string, agents?: string[] }} dirs
 */
export async function loadAll(dirs = {}) {
  const want = new Set(dirs.agents ?? Object.keys(AGENTS))
  const parts = await Promise.all([
    want.has('claude') ? loadClaude(dirs.claude || defaultProjectsDir()) : [],
    want.has('copilot') ? loadCopilot(dirs.copilot || defaultCopilotDir()) : []
  ])
  return parts.flat().filter((t) => t.sessionId && t.entries.some((e) => e.kind === 'prompt'))
}
