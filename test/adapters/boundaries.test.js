import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'

const root = new URL('../../src/adapters/', import.meta.url)
const load = path => import(new URL(path, root))

test('the lockfile and standalone plugin manifests match the Sesswire package version', () => {
  const read = path => JSON.parse(readFileSync(new URL(path, root), 'utf8'))
  const { version } = read('../../package.json')
  const lock = read('../../package-lock.json')
  assert.equal(lock.version, version)
  assert.equal(lock.packages[''].version, version)
  for (const path of ['claude-code/.claude-plugin/plugin.json', 'copilot/plugin.json']) {
    assert.equal(read(path).version, version, path)
  }
})

test('only stable entry points live at the adapter root', () => {
  const entries = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isFile() && /\.[cm]?[jt]s$/.test(entry.name))
  assert.deepEqual(entries.map(entry => entry.name).sort(), ['codex-mcp.js', 'codex-statusline.js', 'qoder-sdk.js'])
})

test('standalone hooks stay local and Node products only share code through shared/', async t => {
  const plugin = new URL('claude-code/', root)
  const manifest = new URL('hooks/hooks.json', plugin)
  const { modules } = JSON.parse(readFileSync(manifest, 'utf8'))
  const bridges = new Map([
    ['shared/address-line.js', 'claude-code/hooks/address-line.js'],
    ['shared/router-settings.js', 'claude-code/hooks/router-settings.js']
  ])
  const extension = 'copilot/extensions/sesswire/extension.mjs'
  const hostImports = new Map([
    ['@github/copilot-sdk/extension', [extension, 'export function joinSession() {}']],
    ['@opencode/plugin', ['opencode/server.ts', 'export const Plugin = { define: value => value }']],
    ['@opencode/plugin/tui', ['opencode/tui.ts', 'export const Plugin = { define: value => value }']],
    ['solid-js', ['opencode/tui.ts', 'export function createEffect() {}']]
  ])
  // Inspect the actual load graph, including re-exports, before the modules are cached.
  const guard = registerHooks({ resolve(specifier, context, next) {
    const parent = context.parentURL
    if (!parent?.startsWith(root.href)) return next(specifier, context)
    const from = parent.slice(root.href.length)
    if (hostImports.has(specifier)) {
      const [entry, source] = hostImports.get(specifier)
      assert.equal(from, entry, from + ' imports ' + specifier)
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) }
    }
    const resolved = next(specifier, context)
    if (parent.startsWith(plugin.href)) {
      assert.ok(resolved.url.startsWith(plugin.href), from + ' imports ' + specifier)
    } else if (from.includes('/') && resolved.url.startsWith(root.href)) {
      const to = resolved.url.slice(root.href.length)
      const owner = from.split('/')[0]
      assert.ok(to.startsWith(owner + '/') || to.startsWith('shared/') || bridges.get(from) === to,
        from + ' imports ' + to)
    }
    return resolved
  } })
  t.after(() => guard.deregister())
  for (const path of modules) {
    const entry = new URL(path, manifest)
    assert.ok(entry.href.startsWith(plugin.href))
    assert.equal(typeof (await import(entry)).register, 'function')
  }
  for (const path of ['codex-mcp.js', 'qoder-sdk.js', 'copilot/statusline.js', 'opencode/desktop-plugin.js']) {
    await load(path)
  }
  for (const path of ['opencode/server.ts', 'opencode/tui.ts']) {
    const { default: entry } = await load(path)
    assert.equal(entry.id, 'sesswire')
    assert.equal(typeof entry.setup, 'function')
  }
  // Link all static dependencies without starting either stdio process.
  for (const path of [extension, 'opencode/desktop-helper.js']) {
    const entry = new URL(path, root)
    const stop = registerHooks({ load(url, context, next) {
      const module = next(url, context)
      if (url !== entry.href) return module
      return { ...module, source: 'throw new Error("entry linked")\n' + Buffer.from(module.source) }
    } })
    try { await assert.rejects(import(entry), { message: 'entry linked' }) }
    finally { stop.deregister() }
  }
})

test('installed Codex paths and the embedded Qoder SDK expose the product implementations', async () => {
  for (const [entry, path, names] of [
    ['codex-mcp.js', 'codex/mcp.js', ['createCodexMcp', 'windowsCommandLineLength']],
    ['codex-statusline.js', 'codex/statusline.js', ['checkCodexStatusline', 'createCodexStatusline']],
    ['qoder-sdk.js', 'qoder/sdk.js', ['createQoderSdkSession']]
  ]) {
    const api = await load(entry)
    const implementation = await load(path)
    for (const name of names) {
      assert.equal(typeof api[name], 'function', name)
      assert.equal(api[name], implementation[name], name)
    }
  }
})
