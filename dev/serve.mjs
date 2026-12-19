// Dev preview without Orca: runs the real worker against a stand-in host and serves the panel
// with a window.orca shim that forwards to it. Reads your real Claude Code transcripts.
//
//   node dev/serve.mjs [port]      then open http://127.0.0.1:4317/

import http from 'node:http'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import activate from '../worker/main.mjs'
import { loadAll } from '../worker/sources.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const port = Number(process.argv[2]) || 4317

// --- stand-in host: one workspace per transcript cwd -------------------------------------------
const transcripts = await loadAll()
const cwds = [...new Set(transcripts.map((t) => t.cwd).filter(Boolean))]
const workspaces = cwds.map((p, i) => ({ id: `ws-${i}`, kind: 'folder', name: path.basename(p), path: p, branch: null, hostId: 'local' }))
let focused = workspaces.at(-1) ?? null
const log = (...a) => console.log('[host]', ...a)

const host = {
  // Orca's workspaceId is optional here; leave it out so the panel and worker cope without it.
  'workspace.readContext': () => (focused ? { workspaceId: undefined, branch: focused.branch ?? '', displayName: focused.name, terminals: [] } : null),
  'workspace.list': () => ({ workspaces, truncated: false }),
  'agent.listSessions': () => ({ sessions: [], truncated: false }),
  'agents.list': () => ({ agents: [] }),
  'settings.get': () => ({ settings: {} }),
  'terminal.focus': (p) => (log('terminal.focus', p), { focused: true }),
  'agent.resume': (p) => (log('agent.resume', p), { terminalId: 'term-dev', started: true })
}
const handlers = {}
await activate({
  host: { has: (n) => n in host, call: async (n, p) => host[n](p) },
  panels: { handle: (n, fn) => (handlers[n] = fn), post: (n, d) => log('post', n, d) },
  events: { on: () => ({ dispose() {} }) },
  log: (...a) => log(...a)
})

// --- shim injected into the panel --------------------------------------------------------------
const shim = `<script>
window.orca = Object.freeze({
  api: { major: 1, minor: 10 },
  host: {
    has: function (n) { return ${JSON.stringify(Object.keys(host))}.indexOf(n) >= 0 },
    call: function (n, p) { return post('/__dev/host', { name: n, params: p }) }
  },
  plugin: {
    request: function (n, input) {
      // Like Orca: input must be strict JSON, so a field set to undefined is refused.
      var bad = findUndefined(input, 'input')
      if (bad) { var e = new Error(bad + ': Invalid input'); e.code = 'invalid_params'; return Promise.reject(e) }
      return post('/__dev/request', { name: n, input: input })
    },
    on: function () { return { dispose: function () {} } }
  },
  on: function () { return { dispose: function () {} } }
})
function findUndefined(v, path) {
  if (v === undefined) return path
  if (v && typeof v === 'object') for (var k in v) { var r = findUndefined(v[k], path + '.' + k); if (r) return r }
  return null
}
function post(url, body) {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    .then(function (r) { return r.json() })
    .then(function (j) { if (j.error) { var e = new Error(j.error); e.code = 'action_failed'; throw e } return j.result })
}
</script>`

const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' }

http
  .createServer(async (req, res) => {
    try {
      if (req.method === 'POST') {
        let body = ''
        for await (const chunk of req) body += chunk
        const { name, params, input } = JSON.parse(body)
        let result
        if (req.url === '/__dev/host') {
          if (!(name in host)) throw new Error(`unknown host method ${name}`)
          result = await host[name](params)
        } else {
          if (!handlers[name]) throw new Error(`unknown_method ${name}`)
          result = await handlers[name](input ?? {}, {})
          const size = Buffer.byteLength(JSON.stringify(result))
          log(`${name} -> ${(size / 1024).toFixed(1)} KiB${size > 1024 * 1024 ? ' (OVER Orca 1 MiB LIMIT)' : ''}`)
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ result }))
      }
      const rel = req.url === '/' ? 'index.html' : decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '')
      const file = path.join(root, 'panel', rel)
      if (!file.startsWith(path.join(root, 'panel'))) throw new Error('outside panel')
      let data = await readFile(file)
      if (rel === 'index.html') data = Buffer.from(data.toString('utf8').replace('<script src="app.js">', `${shim}\n    <script src="app.js">`))
      res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' })
      res.end(data)
    } catch (err) {
      res.writeHead(req.method === 'POST' ? 200 : 404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: String(err.message || err) }))
    }
  })
  .listen(port, '127.0.0.1', () => {
    console.log(`Session Map dev preview: http://127.0.0.1:${port}/  (${transcripts.length} transcripts, ${workspaces.length} stand-in workspaces)`)
  })
