// GitHub Copilot CLI sessions: ~/.copilot/session-state/<sessionId>/events.jsonl plus
// workspace.yaml (name, cwd, timestamps). Produces the same transcript shape as the Claude Code
// parser in transcripts.mjs, so buildGraph and the panel treat both agents alike.

import path from 'node:path'
import os from 'node:os'
import { cleanPromptText } from './transcripts.mjs'

const TEXT_CAP = 100_000
const cap = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s)

export function defaultCopilotDir(env = process.env) {
  return path.join(env.COPILOT_HOME || path.join(os.homedir(), '.copilot'), 'session-state')
}

/** Strips the Windows long-path prefix Copilot sometimes records (\\?\C:\...). */
export function cleanCwd(p) {
  if (!p) return null
  return String(p).replace(/^\\\\\?\\(UNC\\)?/, (m, unc) => (unc ? '\\\\' : ''))
}

/** workspace.yaml is flat `key: value`; enough to read it without a YAML library. */
export function parseWorkspaceYaml(text) {
  const out = {}
  if (!text) return out
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9_]+):\s?(.*)$/)
    if (!m) continue
    let v = m[2].trim()
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1)
    out[m[1]] = v === 'true' ? true : v === 'false' ? false : v
  }
  return out
}

/** Fields a forked session might name its origin with; Copilot's format is not documented. */
function forkOrigin(meta) {
  for (const k of ['forked_from', 'fork_of', 'parent_session_id', 'forked_from_session_id', 'source_session_id']) {
    if (typeof meta[k] === 'string' && meta[k]) return meta[k]
  }
  return null
}

export function parseCopilotSession(eventsText, file = '', yamlText = '') {
  const meta = parseWorkspaceYaml(yamlText)
  const entries = []
  let sessionId = meta.id || path.basename(path.dirname(file)) || null
  let cwd = cleanCwd(meta.cwd)
  let branch = meta.branch || meta.git_branch || null
  let firstTs = null
  let lastTs = null
  let prevId = null
  let model = null

  for (const line of eventsText.split('\n')) {
    if (!line) continue
    let ev
    try {
      ev = JSON.parse(line)
    } catch {
      continue // half-written last line
    }
    if (!ev || !ev.id) continue
    const d = ev.data || {}
    if (ev.type === 'session.start' || ev.type === 'session.resume') {
      if (!sessionId && d.sessionId) sessionId = d.sessionId
      if (!cwd && d.context?.cwd) cwd = cleanCwd(d.context.cwd)
      if (d.context?.branch && !branch) branch = d.context.branch
    }
    if (ev.timestamp) {
      if (!firstTs || ev.timestamp < firstTs) firstTs = ev.timestamp
      if (!lastTs || ev.timestamp > lastTs) lastTs = ev.timestamp
    }
    // A resumed session starts a new parent chain; keep it attached to what came before.
    const e = { uuid: ev.id, parent: ev.parentId ?? prevId, ts: ev.timestamp || null, kind: 'other' }
    prevId = ev.id

    if (ev.type === 'user.message') {
      let t = cleanPromptText(typeof d.content === 'string' ? d.content : '')
      if (Array.isArray(d.attachments) && d.attachments.length) t = `${t}${t ? '\n\n' : ''}[附件 ×${d.attachments.length}]`
      if (t) {
        e.kind = 'prompt'
        e.text = cap(t, TEXT_CAP)
      }
    } else if (ev.type === 'assistant.message') {
      e.kind = 'assistant'
      const text = typeof d.content === 'string' ? d.content.trim() : ''
      e.texts = text ? [cap(text, TEXT_CAP)] : []
      e.tools = Array.isArray(d.toolRequests) ? d.toolRequests.length : 0
      e.model = d.model || model
      if (d.model) model = d.model
    }
    entries.push(e)
  }

  const userNamed = meta.name && meta.name !== 'New session'
  return {
    agent: 'copilot',
    sessionId,
    file,
    cwd,
    branch,
    customTitle: userNamed ? meta.name : null,
    summaryTitle: null,
    firstTs: firstTs || meta.created_at || null,
    lastTs: lastTs || meta.updated_at || null,
    forkedFromSession: forkOrigin(meta),
    entries
  }
}
