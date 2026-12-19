// Runs the real worker (activate) against a stand-in Orca host and fixture session folders.

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import activate from '../worker/main.mjs'

let tmp
let projA
let projB
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n'

before(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'chat-canvas-'))
  projA = path.join(tmp, 'repo-a')
  projB = path.join(tmp, 'repo-b')

  // Claude Code: one session in repo-a
  const claudeDir = path.join(tmp, 'claude', 'projects', 'repo-a')
  await mkdir(claudeDir, { recursive: true })
  await writeFile(
    path.join(claudeDir, 'c-1.jsonl'),
    jsonl([
      { type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-01T00:00:00Z', cwd: projA, message: { role: 'user', content: 'claude question' } },
      { type: 'assistant', uuid: 'u2', parentUuid: 'u1', timestamp: '2026-12-01T00:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: 'claude answer' }] } }
    ])
  )

  // Copilot CLI: one session in repo-b
  const copDir = path.join(tmp, 'copilot', 'session-state', 'p-1')
  await mkdir(copDir, { recursive: true })
  await writeFile(path.join(copDir, 'workspace.yaml'), `id: p-1\ncwd: \\\\?\\${projB}\nname: Copilot work\nuser_named: true\n`)
  await writeFile(
    path.join(copDir, 'events.jsonl'),
    jsonl([
      { type: 'session.start', id: 'e1', parentId: null, timestamp: '2026-12-02T00:00:00Z', data: { sessionId: 'p-1' } },
      { type: 'user.message', id: 'e2', parentId: 'e1', timestamp: '2026-12-02T00:00:01Z', data: { content: 'copilot question' } },
      { type: 'assistant.message', id: 'e3', parentId: 'e2', timestamp: '2026-12-02T00:00:02Z', data: { content: 'copilot answer', toolRequests: [{ name: 'view' }] } }
    ])
  )
  // A Copilot session folder with no events yet must be skipped.
  await mkdir(path.join(tmp, 'copilot', 'session-state', 'empty'), { recursive: true })
})

after(async () => {
  await rm(tmp, { recursive: true, force: true })
})

/** A stand-in host. Like Orca, it rejects params holding undefined. */
function makeHost({ running = [] } = {}) {
  const calls = []
  const workspaces = [
    { id: 'ws-a', kind: 'worktree', name: 'repo-a', path: projA, branch: 'main', hostId: 'local' },
    { id: 'ws-b', kind: 'folder', name: 'repo-b', path: projB, branch: null, hostId: 'local' }
  ]
  const methods = {
    'settings.get': () => ({ settings: { claudeProjectsDir: path.join(tmp, 'claude', 'projects'), copilotSessionDir: path.join(tmp, 'copilot', 'session-state') } }),
    'workspace.list': () => ({ workspaces, truncated: false }),
    'agent.listSessions': () => ({ sessions: running.map((r) => ({ sessionId: r.sessionId, agent: r.agent, workspaceId: r.workspaceId, running: true })), truncated: false }),
    'agents.list': ({ workspaceId }) => ({ agents: running.filter((r) => r.workspaceId === workspaceId).map((r) => ({ terminalId: r.terminalId, sessionId: r.sessionId, state: 'working' })) }),
    'terminal.focus': () => ({ focused: true }),
    'agent.resume': () => ({ terminalId: 'term-new', started: true })
  }
  const handlers = {}
  const orca = {
    host: {
      has: (n) => n in methods,
      call: async (n, p) => {
        if (JSON.stringify(p) !== JSON.stringify(JSON.parse(JSON.stringify(p ?? {}))) || hasUndefined(p)) {
          throw Object.assign(new Error('Invalid input'), { code: 'invalid_params' })
        }
        calls.push([n, p])
        return methods[n](p ?? {})
      }
    },
    panels: { handle: (n, fn) => (handlers[n] = fn), post: () => {} },
    events: { on: () => ({ dispose() {} }) },
    log: () => {}
  }
  return { orca, handlers, calls }
}
function hasUndefined(v) {
  if (v === undefined) return true
  return !!v && typeof v === 'object' && Object.values(v).some(hasUndefined)
}

test('map.load "all" returns both agents', async () => {
  const { orca, handlers } = makeHost()
  await activate(orca)
  const res = await handlers['map.load']({ scope: 'all' })
  assert.equal(res.scope, 'all')
  assert.deepEqual(res.sessions.map((s) => s.agent).sort(), ['claude', 'copilot'])
  assert.equal(res.cards.length, 2)
  assert.equal(res.sessions.find((s) => s.agent === 'copilot').title, 'Copilot work')
})

test('map.load for a workspace keeps only sessions under its path', async () => {
  const { orca, handlers } = makeHost()
  await activate(orca)
  const a = await handlers['map.load']({ scope: 'workspace', workspaceId: 'ws-a' })
  assert.equal(a.scope, 'workspace')
  assert.equal(a.workspace.name, 'repo-a')
  assert.deepEqual(a.cards.map((c) => c.q), ['claude question'])
  // No workspaceId (Orca leaves it optional): found by name instead.
  const b = await handlers['map.load']({ scope: 'workspace', hint: { displayName: 'repo-b', branch: '' } })
  assert.equal(b.workspace.id, 'ws-b')
  assert.deepEqual(b.cards.map((c) => c.q), ['copilot question'])
})

test('map.load with an unknown workspace falls back to everything', async () => {
  const { orca, handlers } = makeHost()
  await activate(orca)
  const res = await handlers['map.load']({ scope: 'workspace', hint: { displayName: 'nope', branch: '' } })
  assert.equal(res.scope, 'all')
  assert.equal(res.cards.length, 2)
})

test('card.detail returns the full reply', async () => {
  const { orca, handlers } = makeHost()
  await activate(orca)
  await handlers['map.load']({ scope: 'all' })
  const d = await handlers['card.detail']({ id: 'e2' })
  assert.equal(d.agent, 'copilot')
  assert.equal(d.answer, 'copilot answer')
  assert.equal(d.tools, 1)
})

test('session.open resumes with the session\'s own agent in the matching workspace', async () => {
  const { orca, handlers, calls } = makeHost()
  await activate(orca)
  await handlers['map.load']({ scope: 'all' })
  const r = await handlers['session.open']({ sessionId: 'p-1' })
  assert.deepEqual(r, { ok: true, action: 'resumed' })
  assert.deepEqual(calls.find(([n]) => n === 'agent.resume')[1], { workspaceId: 'ws-b', agent: 'copilot', sessionId: 'p-1' })
})

test('session.open focuses a session that already runs', async () => {
  const { orca, handlers, calls } = makeHost({ running: [{ sessionId: 'c-1', agent: 'claude', workspaceId: 'ws-a', terminalId: 'term-7' }] })
  await activate(orca)
  await handlers['map.load']({ scope: 'all' })
  const r = await handlers['session.open']({ sessionId: 'c-1' })
  assert.deepEqual(r, { ok: true, action: 'focused' })
  assert.deepEqual(calls.find(([n]) => n === 'terminal.focus')[1], { terminalId: 'term-7' })
  assert.ok(!calls.some(([n]) => n === 'agent.resume'))
})

test('session.open without a matching workspace returns the manual command', async () => {
  const { orca, handlers } = makeHost()
  orca.host.has = (n) => n !== 'workspace.list' && n !== 'agent.listSessions'
  await activate(orca)
  await handlers['map.load']({ scope: 'all' })
  const r = await handlers['session.open']({ sessionId: 'p-1' })
  assert.equal(r.ok, false)
  assert.equal(r.command, 'copilot --resume p-1')
})
