import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildGraph, cardDetail, cleanPromptText, isInside, parseTranscript, toMapPayload } from '../worker/transcripts.mjs'

const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
let clock = 0
const ts = () => new Date(Date.UTC(2026, 11, 1, 0, 0, clock++)).toISOString()
const user = (uuid, parentUuid, content, extra = {}) => ({ type: 'user', uuid, parentUuid, timestamp: ts(), cwd: 'C:\\repo', gitBranch: 'main', message: { role: 'user', content }, ...extra })
const asst = (uuid, parentUuid, content) => ({ type: 'assistant', uuid, parentUuid, timestamp: ts(), message: { role: 'assistant', model: 'claude-opus-5-5', content } })
const toolResult = (uuid, parentUuid) => user(uuid, parentUuid, [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }])

// Session A: q1 -> (tool call) -> answer, q2, then a rewind: q2b also branches off q1's answer.
const A = jsonl([
  { type: 'custom-title', customTitle: '会话 A', sessionId: 'A' },
  user('a1', null, '<system-reminder>ignore me</system-reminder>第一个问题'),
  asst('a2', 'a1', [{ type: 'text', text: '我先查一下' }, { type: 'tool_use', id: 't', name: 'Read', input: {} }]),
  toolResult('a3', 'a2'),
  asst('a4', 'a3', [{ type: 'text', text: '第一个回答' }]),
  user('a5', 'a4', '第二个问题'),
  asst('a6', 'a5', [{ type: 'text', text: '第二个回答' }]),
  user('a7', 'a4', '换个问法的第二个问题'),
  asst('a8', 'a7', [{ type: 'text', text: '另一个回答' }]),
  user('meta', 'a8', 'caveat', { isMeta: true }),
  user('cmd', 'a8', '<command-name>/compact</command-name><command-args>keep notes</command-args>')
]) + '{"type":"user","uuid":"broken"' // half-written last line while the agent writes

// Session B: forked from A after q1 (copies a1..a4, then goes its own way).
const B = jsonl([
  user('a1', null, '第一个问题'),
  asst('a2', 'a1', [{ type: 'text', text: '我先查一下' }]),
  toolResult('a3', 'a2'),
  asst('a4', 'a3', [{ type: 'text', text: '第一个回答' }]),
  user('b1', 'a4', 'B 的问题'),
  asst('b2', 'b1', [{ type: 'text', text: 'B 的回答' }])
])

// Session C: continued from B after compaction (logicalParentUuid, no parentUuid).
const C = jsonl([
  { type: 'system', subtype: 'compact_boundary', uuid: 'c0', parentUuid: null, logicalParentUuid: 'b2', timestamp: ts() },
  user('cs', 'c0', 'This session is being continued...', { isCompactSummary: true }),
  user('c1', 'cs', 'C 的问题'),
  asst('c2', 'c1', [{ type: 'text', text: 'C 的回答' }])
])

const parse = (text, id) => parseTranscript(text, `/x/${id}.jsonl`)

test('cleanPromptText strips harness tags and keeps slash commands', () => {
  assert.equal(cleanPromptText('<system-reminder>x</system-reminder> hi '), 'hi')
  assert.equal(cleanPromptText('<command-name>/autocompact</command-name><command-message>a</command-message><command-args>auto all</command-args>'), '/autocompact auto all')
  assert.equal(cleanPromptText('<bash-input>ls</bash-input>'), '! ls')
  assert.equal(cleanPromptText('<task-notification><task-id>x</task-id></task-notification>'), '')
})

test('one card per real prompt, replies folded in, rewinds become branches', () => {
  const a = parse(A, 'A')
  assert.equal(a.cwd, 'C:\\repo')
  assert.equal(a.branch, 'main')
  const g = buildGraph([a])
  const ids = [...g.cards.keys()].sort()
  assert.deepEqual(ids, ['a1', 'a5', 'a7', 'cmd'])
  const c1 = g.cards.get('a1')
  assert.equal(c1.prompt, '第一个问题')
  assert.deepEqual(c1.texts, ['我先查一下', '第一个回答'])
  assert.equal(c1.tools, 1)
  assert.equal(g.cards.get('a5').parent, 'a1')
  assert.equal(g.cards.get('a7').parent, 'a1') // the rewind branch
  assert.equal(g.cards.get('cmd').prompt, '/compact keep notes')
  assert.equal(g.sessions[0].title, '会话 A')
})

test('a forked session hangs off the card it was forked from', () => {
  clock = 100
  const g = buildGraph([parse(A, 'A'), parse(B, 'B')])
  assert.equal(g.cards.get('a1').sessionId, 'A') // shared card stays with the original
  assert.equal(g.cards.get('b1').sessionId, 'B')
  assert.equal(g.cards.get('b1').parent, 'a1')
  const b = g.sessions.find((s) => s.id === 'B')
  assert.deepEqual(b.forkedFrom, { sessionId: 'A', cardId: 'a1' })
  assert.equal(b.cardCount, 1)
  assert.equal(b.title, 'B 的问题')
})

test('a compacted-and-continued session links through logicalParentUuid', () => {
  const g = buildGraph([parse(A, 'A'), parse(B, 'B'), parse(C, 'C')])
  assert.equal(g.cards.get('c1').parent, 'b1')
  assert.ok(!g.cards.has('cs'), 'compact summary is not a card')
  assert.deepEqual(g.sessions.find((s) => s.id === 'C').forkedFrom, { sessionId: 'B', cardId: 'b1' })
})

test('payload stays under the size budget and detail returns full text', () => {
  const g = buildGraph([parse(A, 'A')])
  const p = toMapPayload(g)
  assert.equal(p.cards.length, 4)
  assert.equal(p.cards.find((c) => c.id === 'a1').a, '第一个回答')
  const small = toMapPayload(g, { maxBytes: 10 })
  assert.equal(small.trimmed, true)
  assert.ok(small.cards.every((c) => c.a === ''))
  const d = cardDetail(g, 'a1')
  assert.equal(d.answer, '我先查一下\n\n第一个回答')
  assert.equal(cardDetail(g, 'nope'), null)
})

test('isInside matches Windows paths case-insensitively', () => {
  assert.ok(isInside('C:\\Repo\\sub', 'c:/repo'))
  assert.ok(isInside('c:/repo', 'C:\\repo\\'))
  assert.ok(!isInside('c:/repository', 'c:/repo'))
})
