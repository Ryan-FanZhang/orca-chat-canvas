// Session Map worker: reads Claude Code and GitHub Copilot CLI sessions from disk and answers the panel.
//
//   map.load     { scope: 'workspace' | 'all', workspaceId? } -> { scope, workspace, sessions, cards, trimmed }
//   card.detail  { id }                                       -> full prompt and reply of one card
//   session.open { sessionId }                                -> focuses its terminal, or resumes it
//
// It posts 'map.changed' to the panel when an agent's status changes, so the map refreshes.

import { buildGraph, cardDetail, isInside, toMapPayload } from './transcripts.mjs'
import { AGENTS, loadAll } from './sources.mjs'

/** @param {any} orca */
export default async function activate(orca) {
  const has = (name) => {
    try {
      return orca.host.has ? orca.host.has(name) : true
    } catch {
      return false
    }
  }
  const call = async (name, params) => {
    if (!has(name)) return null
    try {
      return await orca.host.call(name, params ?? {})
    } catch (error) {
      orca.log?.(`${name} failed: ${error?.code || ''} ${error?.message || error}`)
      return null
    }
  }

  /** Session folders per agent; an empty setting means the agent's default location. */
  async function sourceDirs() {
    const s = (await call('settings.get'))?.settings ?? {}
    const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
    const agents = Object.keys(AGENTS).filter((a) => s[`show${a[0].toUpperCase()}${a.slice(1)}`] !== false)
    return { claude: str(s.claudeProjectsDir), copilot: str(s.copilotSessionDir), agents }
  }

  async function workspaces() {
    const r = await call('workspace.list')
    return r?.workspaces ?? []
  }

  // workspace.readContext and workspace.list may name a workspace differently; fall back to
  // its name and branch.
  async function resolveWorkspace(workspaceId, hint) {
    const all = await workspaces()
    return (
      all.find((w) => w.id === workspaceId) ||
      (hint ? all.find((w) => w.name === hint.displayName && (!hint.branch || w.branch === hint.branch)) : null) ||
      null
    )
  }

  /** Session ids Orca's own history ties to a workspace (agent.listSessions, history:read). */
  async function historySessionIds(workspaceId) {
    const r = await call('agent.listSessions', { workspaceId, limit: 200 })
    return new Set((r?.sessions ?? []).filter((s) => s.agent in AGENTS).map((s) => s.sessionId))
  }

  let lastGraph = null

  orca.panels.handle('map.load', async (input = {}) => {
    const all = await loadAll(await sourceDirs())
    let picked = all
    let workspace = null
    const wantWorkspace = input.scope !== 'all' && (input.workspaceId || input.hint?.displayName)
    if (wantWorkspace) workspace = await resolveWorkspace(input.workspaceId, input.hint)
    const ids = workspace || (wantWorkspace && input.workspaceId) ? await historySessionIds(workspace?.id ?? input.workspaceId) : new Set()
    // Without a workspace Orca can name, show everything rather than an empty map.
    if (wantWorkspace && (workspace || ids.size)) {
      picked = all.filter((t) => ids.has(t.sessionId) || (workspace && isInside(t.cwd, workspace.path)))
      // Keep the sessions a picked one was forked or continued from, so its branch has a root.
      const graphAll = buildGraph(all)
      const need = new Set(picked.map((t) => t.sessionId))
      let grew = true
      while (grew) {
        grew = false
        for (const s of graphAll.sessions) {
          if (need.has(s.id) && s.forkedFrom && !need.has(s.forkedFrom.sessionId)) {
            need.add(s.forkedFrom.sessionId)
            grew = true
          }
        }
      }
      picked = all.filter((t) => need.has(t.sessionId))
    }
    lastGraph = buildGraph(picked)
    return {
      scope: wantWorkspace && (workspace || ids.size) ? 'workspace' : 'all',
      workspace: workspace ? { id: workspace.id, name: workspace.name, path: workspace.path, branch: workspace.branch } : null,
      ...toMapPayload(lastGraph)
    }
  })

  orca.panels.handle('card.detail', async ({ id } = {}) => {
    if (!lastGraph || !lastGraph.cards.has(id)) lastGraph = buildGraph(await loadAll(await sourceDirs()))
    return cardDetail(lastGraph, id)
  })

  orca.panels.handle('session.open', async ({ sessionId } = {}) => {
    if (!sessionId) return { ok: false, reason: '缺少 sessionId' }
    if (!lastGraph?.sessions.some((s) => s.id === sessionId)) lastGraph = buildGraph(await loadAll(await sourceDirs()))
    const session = lastGraph.sessions.find((s) => s.id === sessionId)
    const agent = session?.agent && AGENTS[session.agent] ? session.agent : 'claude'
    const command = AGENTS[agent].resume(sessionId)

    // Orca's history knows which workspace a session belongs to and whether it runs now.
    const hist = await call('agent.listSessions', { limit: 200 })
    const row = hist?.sessions?.find((s) => s.sessionId === sessionId)
    let workspaceId = row?.workspaceId ?? null

    if (!workspaceId) {
      const ws = session?.cwd ? (await workspaces()).find((w) => isInside(session.cwd, w.path)) : null
      workspaceId = ws?.id ?? null
    }
    if (!workspaceId) return { ok: false, reason: 'Orca 里没有包含这个会话目录的工作区', command }

    if (row?.running) {
      const agents = await call('agents.list', { workspaceId })
      const live = agents?.agents?.find((a) => a.sessionId === sessionId && a.terminalId)
      if (live) {
        const f = await call('terminal.focus', { terminalId: live.terminalId })
        if (f?.focused) return { ok: true, action: 'focused' }
      }
    }
    const r = await call('agent.resume', { workspaceId, agent, sessionId })
    if (r?.terminalId) {
      await call('terminal.focus', { terminalId: r.terminalId })
      return { ok: true, action: r.started ? 'resumed' : 'focused' }
    }
    return { ok: false, reason: 'Orca 没能恢复这个会话', command }
  })

  // Refresh the panel shortly after agents change state (a turn ended, a session started...).
  let timer = null
  orca.events?.on?.('agent.status.changed', (payload) => {
    clearTimeout(timer)
    timer = setTimeout(() => orca.panels.post('map.changed', { sessionId: payload?.sessionId ?? null }), 1500)
  })
}

export function deactivate() {}
