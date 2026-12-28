import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'

const root = new URL('../../src/adapters/', import.meta.url)
const load = path => import(new URL(path, root))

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
  // Inspect the actual load graph, including re-exports, before the modules are cached.
  const guard = registerHooks({ resolve(specifier, context, next) {
    const resolved = next(specifier, context)
    const parent = context.parentURL
    if (!parent?.startsWith(root.href)) return resolved
    const from = parent.slice(root.href.length)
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
  for (const path of ['codex-mcp.js', 'qoder-sdk.js', 'copilot/adapter.js', 'copilot/statusline.js', 'opencode/window.js']) {
    await load(path)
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
