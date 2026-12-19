// Static checks that need no Orca install, so they run in CI:
//   - every .js/.mjs file parses (node --check)
//   - orca-plugin.json has the fields Orca requires, names files that exist, and agrees with
//     package.json on the version
// `orca plugin validate .` remains the authoritative check where Orca is installed.

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const errors = []
const fail = (msg) => errors.push(msg)

// --- syntax -------------------------------------------------------------------------------------
const SKIP = new Set(['node_modules', '.git', '.orca'])
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue
    const p = path.join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(m?js)$/.test(name)) out.push(p)
  }
  return out
}
const sources = walk(root)
for (const file of sources) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' })
  } catch (e) {
    fail(`syntax: ${path.relative(root, file)}\n${e.stderr?.toString().trim()}`)
  }
}

// --- manifest -----------------------------------------------------------------------------------
const manifest = JSON.parse(readFileSync(path.join(root, 'orca-plugin.json'), 'utf8'))
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))

for (const key of ['manifestVersion', 'execution', 'id', 'name', 'version', 'engines']) {
  if (manifest[key] === undefined) fail(`manifest: missing "${key}"`)
}
if (manifest.manifestVersion !== 2) fail('manifest: manifestVersion must be 2')
if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(manifest.id ?? '')) fail('manifest: id must be kebab-case')
if (/^orca-/.test(manifest.id ?? '')) fail('manifest: ids starting "orca-" install only from Orca\'s official catalog')
if (!/^\d+\.\d+\.\d+/.test(manifest.version ?? '')) fail('manifest: version must be semver')
if (manifest.version !== pkg.version) fail(`version mismatch: orca-plugin.json ${manifest.version} vs package.json ${pkg.version}`)
if (!/^>=\d+\.\d+\.\d+$/.test(manifest.engines?.orca ?? '')) fail('manifest: engines.orca must look like ">=x.y.z"')
if (manifest.publisher !== undefined) fail('manifest: leave "publisher" out; Orca derives it from the repository owner')

const files = [manifest.main, ...(manifest.contributes?.panels ?? []).map((p) => p.entry)].filter(Boolean)
for (const rel of files) {
  if (rel.includes('..')) fail(`manifest: "${rel}" must stay inside the plugin folder`)
  else if (!existsSync(path.join(root, rel))) fail(`manifest: "${rel}" does not exist`)
}

const capabilities = new Set((manifest.capabilities ?? []).map((c) => c.kind))
if ((manifest.contributes?.settings ?? []).length && !capabilities.has('settings:own')) {
  fail('manifest: contributes.settings needs the settings:own capability')
}
if ((manifest.contributes?.events ?? []).some((e) => e.on.startsWith('agent.')) && !capabilities.has('agent:read')) {
  fail('manifest: agent events need the agent:read capability')
}

// Every host method the worker calls must be covered by a declared capability.
const NEEDS = {
  'workspace.list': 'workspace:read',
  'workspace.readContext': 'workspace:read',
  'agent.listSessions': 'history:read',
  'agents.list': 'agent:read',
  'agent.resume': 'agent:launch',
  'terminal.focus': 'workspace:write',
  'settings.get': 'settings:own'
}
const called = new Set()
for (const file of sources.filter((f) => !f.includes(`${path.sep}dev${path.sep}`) && !f.includes(`${path.sep}test${path.sep}`))) {
  for (const m of readFileSync(file, 'utf8').matchAll(/call\(\s*'([a-zA-Z.]+)'/g)) called.add(m[1])
}
for (const method of called) {
  const need = NEEDS[method]
  if (!need) fail(`host method "${method}" is not in scripts/check.mjs NEEDS; add its capability there`)
  else if (!capabilities.has(need)) fail(`host method "${method}" needs capability ${need}`)
}

if (errors.length) {
  console.error(errors.map((e) => `✖ ${e}`).join('\n'))
  process.exit(1)
}
console.log(`✔ ${sources.length} files parse; manifest ${manifest.id}@${manifest.version} ok; host methods covered: ${[...called].sort().join(', ')}`)
