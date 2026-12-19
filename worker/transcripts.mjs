// Reads Claude Code transcripts (~/.claude/projects/<project>/<sessionId>.jsonl) and turns them
// into a card graph: one card per real user prompt, with the assistant's reply folded in.
// Pure Node, no Orca APIs, so it can be tested on its own.

import { readdir } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const PROMPT_PREVIEW = 160
const ANSWER_PREVIEW = 220
const TEXT_CAP = 100_000

export function defaultProjectsDir(env = process.env) {
  const base = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
  return path.join(base, 'projects')
}

// ---------------------------------------------------------------------------------------------
// Prompt text

const DROP_BLOCKS =
  /<(system-reminder|task-notification|current_datetime|local-command-caveat|local-command-stdout|local-command-stderr|bash-stdout|bash-stderr|command-message)>[\s\S]*?<\/\1>/g

export function cleanPromptText(raw) {
  if (typeof raw !== 'string') return ''
  const name = raw.match(/<command-name>\s*([^<]*?)\s*<\/command-name>/)
  if (name) {
    const args = raw.match(/<command-args>([\s\S]*?)<\/command-args>/)
    const cmd = name[1].startsWith('/') ? name[1] : `/${name[1]}`
    return `${cmd} ${args ? args[1].trim() : ''}`.trim()
  }
  const bash = raw.match(/<bash-input>([\s\S]*?)<\/bash-input>/)
  if (bash) return `! ${bash[1].trim()}`
  return raw.replace(DROP_BLOCKS, '').trim()
}

function contentParts(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return Array.isArray(content) ? content : []
}

function promptText(message) {
  const out = []
  for (const part of contentParts(message?.content)) {
    if (part.type === 'text') {
      const t = cleanPromptText(part.text)
      if (t) out.push(t)
    } else if (part.type === 'image') {
      out.push('[图片]')
    }
  }
  return out.join('\n\n')
}

function isToolResult(message) {
  return contentParts(message?.content).some((p) => p.type === 'tool_result')
}

const cap = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s)
const oneLine = (s, n) =>
  cap(
    s
      .replace(/```[\s\S]*?```/g, ' [代码] ')
      .replace(/\*\*|__|`|^#+\s*|^\s*[-*]\s+|^\|.*\|$/gm, '')
      .replace(/\s+/g, ' ')
      .trim(),
    n
  )

// ---------------------------------------------------------------------------------------------
// One file

/**
 * Parses one transcript. Keeps every entry that has a uuid, since the parent chain runs through
 * attachments and system rows too, but only prompt and reply text is kept.
 */
export function parseTranscript(text, file = '') {
  const entries = []
  let sessionId = path.basename(file, '.jsonl') || null
  let cwd = null
  let branch = null
  let customTitle = null
  let summaryTitle = null
  let firstTs = null
  let lastTs = null

  for (const line of text.split('\n')) {
    if (!line) continue
    let o
    try {
      o = JSON.parse(line)
    } catch {
      continue // a half-written last line while the agent is still running
    }
    if (o.type === 'custom-title' && o.customTitle) customTitle = o.customTitle
    if (o.type === 'summary' && o.summary) summaryTitle = o.summary
    if (o.sessionId && !sessionId) sessionId = o.sessionId
    if (!o.uuid || o.isSidechain) continue
    if (o.cwd && !cwd) cwd = o.cwd
    if (o.gitBranch && o.gitBranch !== 'HEAD') branch = o.gitBranch
    if (o.timestamp) {
      if (!firstTs || o.timestamp < firstTs) firstTs = o.timestamp
      if (!lastTs || o.timestamp > lastTs) lastTs = o.timestamp
    }

    const e = { uuid: o.uuid, parent: o.parentUuid ?? o.logicalParentUuid ?? null, ts: o.timestamp || null, kind: 'other' }
    if (o.type === 'user' && !o.isMeta && !o.isCompactSummary && !isToolResult(o.message)) {
      const t = promptText(o.message)
      if (t && !t.startsWith('[Request interrupted')) {
        e.kind = 'prompt'
        e.text = cap(t, TEXT_CAP)
      }
    } else if (o.type === 'assistant') {
      e.kind = 'assistant'
      e.texts = []
      e.tools = 0
      e.model = o.message?.model || null
      for (const part of contentParts(o.message?.content)) {
        if (part.type === 'text' && part.text?.trim()) e.texts.push(cap(part.text.trim(), TEXT_CAP))
        else if (part.type === 'tool_use') e.tools++
      }
    }
    entries.push(e)
  }

  return { agent: 'claude', sessionId, file, cwd, branch, customTitle, summaryTitle, firstTs, lastTs, forkedFromSession: null, entries }
}

// ---------------------------------------------------------------------------------------------
// Claude Code files

export async function listTranscriptFiles(projectsDir) {
  let dirs
  try {
    dirs = await readdir(projectsDir, { withFileTypes: true })
  } catch {
    return []
  }
  const files = []
  for (const d of dirs) {
    if (!d.isDirectory()) continue
    const dir = path.join(projectsDir, d.name)
    let names
    try {
      names = await readdir(dir)
    } catch {
      continue
    }
    for (const n of names) if (n.endsWith('.jsonl')) files.push(path.join(dir, n))
  }
  return files
}

// ---------------------------------------------------------------------------------------------
// Card graph across files

/**
 * Builds cards from several transcripts. A uuid that appears in several files (a resumed,
 * forked or compacted-and-continued session copies earlier rows) belongs to the session that
 * started first, so a fork shows as a branch off the card it was forked from.
 */
export function buildGraph(transcripts) {
  const sorted = [...transcripts].sort((a, b) => String(a.firstTs).localeCompare(String(b.firstTs)))

  const byUuid = new Map() // uuid -> entry (first file wins; copies are identical)
  const owner = new Map() // uuid -> sessionId
  for (const t of sorted) {
    for (const e of t.entries) {
      if (!byUuid.has(e.uuid)) {
        byUuid.set(e.uuid, e)
        owner.set(e.uuid, t.sessionId)
      }
    }
  }

  // Nearest prompt at or above a uuid, memoised.
  const cardOf = new Map()
  function nearestCard(uuid) {
    const path_ = []
    let cur = uuid
    let found = null
    const seen = new Set()
    while (cur && !seen.has(cur)) {
      seen.add(cur)
      if (cardOf.has(cur)) {
        found = cardOf.get(cur)
        break
      }
      const e = byUuid.get(cur)
      if (!e) break
      path_.push(cur)
      if (e.kind === 'prompt') {
        found = cur
        break
      }
      cur = e.parent
    }
    for (const p of path_) cardOf.set(p, found)
    return found
  }

  const cards = new Map()
  for (const [uuid, e] of byUuid) {
    if (e.kind !== 'prompt') continue
    const parentEntry = e.parent ? byUuid.get(e.parent) : null
    cards.set(uuid, {
      id: uuid,
      sessionId: owner.get(uuid),
      parent: parentEntry ? nearestCard(e.parent) : null,
      ts: e.ts,
      prompt: e.text,
      texts: [],
      tools: 0,
      model: null
    })
  }
  for (const [, e] of byUuid) {
    if (e.kind !== 'assistant') continue
    const c = cards.get(nearestCard(e.parent))
    if (!c) continue
    c.texts.push(...e.texts)
    c.tools += e.tools
    if (e.model) c.model = e.model
  }

  const byTs = (a, b) => String(a.ts).localeCompare(String(b.ts))
  const ownCards = (id) => [...cards.values()].filter((c) => c.sessionId === id).sort(byTs)

  // A session whose metadata names its origin but shares no rows with it (e.g. a Copilot fork):
  // hang it off the origin's last card from before it started.
  for (const t of sorted) {
    if (!t.forkedFromSession) continue
    const first = ownCards(t.sessionId)[0]
    if (!first || first.parent) continue
    const before = ownCards(t.forkedFromSession).filter((c) => String(c.ts) <= String(first.ts))
    if (before.length) first.parent = before.at(-1).id
  }

  const sessions = []
  for (const t of sorted) {
    const own = ownCards(t.sessionId)
    if (!own.length) continue
    const first = own[0]
    const forkParent = first.parent ? cards.get(first.parent) : null
    sessions.push({
      id: t.sessionId,
      agent: t.agent || 'claude',
      title: t.customTitle || t.summaryTitle || oneLine(first.prompt, 60),
      cwd: t.cwd,
      branch: t.branch,
      firstTs: t.firstTs,
      lastTs: t.lastTs,
      cardCount: own.length,
      forkedFrom: forkParent && forkParent.sessionId !== t.sessionId ? { sessionId: forkParent.sessionId, cardId: forkParent.id } : null
    })
  }
  return { sessions, cards }
}

/** The compact form the panel draws: previews only. */
export function toMapPayload(graph, { maxBytes = 900_000 } = {}) {
  const cards = [...graph.cards.values()].map((c) => ({
    id: c.id,
    s: c.sessionId,
    p: c.parent,
    ts: c.ts,
    q: oneLine(c.prompt, PROMPT_PREVIEW),
    a: oneLine(c.texts.at(-1) || '', ANSWER_PREVIEW),
    tools: c.tools
  }))
  let payload = { sessions: graph.sessions, cards, trimmed: false }
  // plugin.request answers are capped at 1 MiB: drop reply previews first if it gets close.
  if (Buffer.byteLength(JSON.stringify(payload)) > maxBytes) {
    payload = { sessions: graph.sessions, cards: cards.map((c) => ({ ...c, a: '' })), trimmed: true }
  }
  return payload
}

export function cardDetail(graph, id, { maxChars = 200_000 } = {}) {
  const c = graph.cards.get(id)
  if (!c) return null
  const answer = c.texts.join('\n\n')
  return {
    id: c.id,
    sessionId: c.sessionId,
    agent: graph.sessions.find((s) => s.id === c.sessionId)?.agent ?? 'claude',
    ts: c.ts,
    model: c.model,
    tools: c.tools,
    prompt: cap(c.prompt, maxChars / 4),
    answer: cap(answer, maxChars),
    truncated: answer.length > maxChars
  }
}

// ---------------------------------------------------------------------------------------------
// Paths

export function normPath(p) {
  if (!p) return ''
  let s = String(p).replace(/\\/g, '/').replace(/\/+$/, '')
  if (/^[a-z]:/i.test(s) || process.platform === 'win32') s = s.toLowerCase()
  return s
}

export function isInside(child, parent) {
  const c = normPath(child)
  const p = normPath(parent)
  return !!p && (c === p || c.startsWith(`${p}/`))
}
