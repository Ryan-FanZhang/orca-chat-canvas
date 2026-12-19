import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cleanCwd, parseCopilotSession, parseWorkspaceYaml } from '../worker/copilot.mjs'
import { buildGraph, cardDetail, parseTranscript, toMapPayload } from '../worker/transcripts.mjs'

let n = 0
const ts = () => new Date(Date.UTC(2026, 11, 5, 3, 0, n++)).toISOString()
const ev = (id, parentId, type, data = {}) => ({ type, id, parentId, timestamp: ts(), data })
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n'

const yaml = `id: s1
cwd: \\\\?\\C:\\Users\\me\\proj
client_name: github/autopilot
name: 接入 copilot 看板
user_named: true
created_at: 2026-12-05T03:00:00.000Z
updated_at: 2026-12-05T04:00:00.000Z
`

const events = jsonl([
  ev('e1', null, 'session.start', { sessionId: 's1', context: { cwd: '\\\\?\\C:\\Users\\me\\proj' } }),
  ev('e2', 'e1', 'system.message', { role: 'system', content: 'You are GitHub Copilot' }),
  ev('e3', 'e2', 'user.message', { content: '把看板接进来', transformedContent: '<current_datetime>x</current_datetime>\n\n把看板接进来' }),
  ev('e4', 'e3', 'assistant.turn_start', { turnId: '0' }),
  ev('e5', 'e4', 'assistant.message', { content: '', model: 'claude-opus-5.5', toolRequests: [{ name: 'view' }, { name: 'edit' }] }),
  ev('e6', 'e5', 'tool.execution_complete', { success: true }),
  ev('e7', 'e6', 'assistant.message', { content: '已经接好了。', model: 'claude-opus-5.5', toolRequests: [] }),
  ev('e8', 'e7', 'session.shutdown', {}),
  // resumed later: the chain restarts with parentId null
  ev('e9', null, 'session.resume', { context: { cwd: 'C:\\Users\\me\\proj' } }),
  ev('e10', 'e9', 'user.message', { content: '<current_datetime>2026</current_datetime>继续', attachments: [{ type: 'file' }] }),
  ev('e11', 'e10', 'assistant.message', { content: '继续做完了。', model: 'claude-opus-5.5' }),
  ev('e12', 'e11', 'hook.start', {})
]) + '{"type":"user.message","id":"broken"' // half-written line

test('workspace.yaml and cwd cleanup', () => {
  const m = parseWorkspaceYaml(yaml)
  assert.equal(m.name, '接入 copilot 看板')
  assert.equal(m.user_named, true)
  assert.equal(cleanCwd('\\\\?\\C:\\Users\\me\\proj'), 'C:\\Users\\me\\proj')
  assert.equal(cleanCwd('\\\\?\\UNC\\server\\share'), '\\\\server\\share')
  assert.equal(cleanCwd('C:\\plain'), 'C:\\plain')
})

test('one card per user.message, replies and tool requests folded in, resume stays in one line', () => {
  const t = parseCopilotSession(events, '/x/s1/events.jsonl', yaml)
  assert.equal(t.agent, 'copilot')
  assert.equal(t.sessionId, 's1')
  assert.equal(t.cwd, 'C:\\Users\\me\\proj')
  assert.equal(t.customTitle, '接入 copilot 看板')
  const g = buildGraph([t])
  assert.deepEqual([...g.cards.keys()], ['e3', 'e10'])
  const c1 = g.cards.get('e3')
  assert.equal(c1.prompt, '把看板接进来')
  assert.deepEqual(c1.texts, ['已经接好了。'])
  assert.equal(c1.tools, 2)
  const c2 = g.cards.get('e10')
  assert.equal(c2.parent, 'e3', 'the resumed prompt continues the first one')
  assert.equal(c2.prompt, '继续\n\n[附件 ×1]')
  assert.equal(g.sessions[0].agent, 'copilot')
  assert.equal(cardDetail(g, 'e3').agent, 'copilot')
})

test('"New session" is not used as a title', () => {
  const t = parseCopilotSession(events, '/x/s1/events.jsonl', yaml.replace('接入 copilot 看板', 'New session'))
  assert.equal(buildGraph([t]).sessions[0].title, '把看板接进来')
})

test('a Copilot fork named in workspace.yaml hangs off its origin', () => {
  n = 1000
  const origin = parseCopilotSession(events, '/x/s1/events.jsonl', yaml)
  const forkEvents = jsonl([
    ev('f1', null, 'session.start', { sessionId: 's2' }),
    ev('f2', 'f1', 'user.message', { content: '换个做法' }),
    ev('f3', 'f2', 'assistant.message', { content: '好' })
  ])
  const fork = parseCopilotSession(forkEvents, '/x/s2/events.jsonl', 'id: s2\nforked_from: s1\nname: 分叉\nuser_named: true\n')
  const g = buildGraph([origin, fork])
  assert.equal(g.cards.get('f2').parent, 'e10')
  assert.deepEqual(g.sessions.find((s) => s.id === 's2').forkedFrom, { sessionId: 's1', cardId: 'e10' })
})

test('Claude and Copilot sessions share one map', () => {
  const claude = parseTranscript(
    jsonl([{ type: 'user', uuid: 'u1', parentUuid: null, timestamp: ts(), cwd: 'C:\\Users\\me\\proj', message: { role: 'user', content: 'hi' } }]),
    '/p/c1.jsonl'
  )
  const p = toMapPayload(buildGraph([claude, parseCopilotSession(events, '/x/s1/events.jsonl', yaml)]))
  assert.deepEqual(p.sessions.map((s) => s.agent).sort(), ['claude', 'copilot'])
  assert.equal(p.cards.length, 3)
})
