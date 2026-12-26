import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { addCodex, removeCodex, validateCodex } from '../../src/installer/codex.js'

const current = join(tmpdir(), "代码 # O'Brien", 'app', 'current')
const adapter = join(current, 'src', 'adapters', 'codex-mcp.js')

test('Codex adds just the MCP configuration and undoes it byte for byte', () => {
  for (const original of [
    '', '# comments and no newline', '\ufeffmodel = "test-model"\r\n\r\n[features]\r\nexec = true # enabled\r\n[tui]\r\nstatus_line = ["model"]',
    '# [mcp_servers.sesswire]\n[mcp_servers.other] # third party\ncommand = "other"\n',
    'notes = """\n[mcp_servers.sesswire]\ncommand = "unrelated"\n"""\n',
    "notes = '''\n[mcp_servers.sesswire]\n'''\n[mcp_servers]\nother = { command = 'other' }",
    'mcp_servers.other.command = "other"\n[features]\n# [tui]\n',
    'mcp_servers = {} # empty',
    '"mcp_servers" = { other = { command = "test", args = ["}", "#"], env = { sesswire = "other" } } }\n'
  ]) {
    const { text, change } = addCodex(original, current)
    assert.ok(text.includes(JSON.stringify(adapter)))
    assert.ok(!text.includes('status_line_provider'))
    assert.ok(!text.includes('tui_extensions_statusline'))
    if (original.includes('\r\n')) assert.doesNotMatch(text, /(?<!\r)\n/)
    assert.equal(change.key, 'mcp_servers.sesswire')
    assert.equal(change.before, null)
    assert.deepEqual(change.after.args, [adapter])
    assert.throws(() => addCodex(text, current), /conflict/i)
    assert.deepEqual(removeCodex(text, JSON.parse(JSON.stringify(change))), { text: original, modified: false })
  }
})

test('Codex rejects existing Sesswire keys with quoted, dotted and inline TOML syntax', () => {
  for (const original of [
    '[mcp_servers.sesswire]\ncommand = "other"', '[ mcp_servers . "sesswire" . env ] # existing',
    '["mcp_servers".\'sesswire\']', '[mcp_servers."sess\\u0077ire"]',
    'mcp_servers.sesswire.command = "other"', "[mcp_servers]\n'sesswire' = { command = 'other' }",
    'mcp_servers = { other = { command = "foo" }, sesswire = { command = "other" } }'
  ]) assert.throws(() => addCodex(original, current), /conflict.*mcp_servers\.sesswire/i)
})

test('Codex keeps later edits to its own entry and removes only its block alongside unrelated edits', () => {
  const original = 'model = "first"\n[features]\nother = true\n'
  const { text, change } = addCodex(original, current)
  for (const edited of [text.replace('"node"', '"other"'), text + 'enabled = false\n', text + '[mcp_servers.sesswire.env]\nEXTRA="1"\n']) {
    assert.deepEqual(removeCodex(edited, change), { text: edited, modified: true })
  }
  const suffix = '# user addition\n[tui]\nstatus_line = ["model"]\n'
  assert.deepEqual(removeCodex(text.replace('first', 'second') + suffix, change), {
    text: original.replace('first', 'second') + suffix, modified: false
  })
})

test('Codex preserves later servers in a user inline table', () => {
  const { text, change } = addCodex('mcp_servers = {} # existing', current)
  const edited = text.replace('} # existing', ', other = { command = "other" } } # existing')
  assert.deepEqual(removeCodex(edited, change), {
    text: 'mcp_servers = { other = { command = "other" } } # existing', modified: false
  })
})

test('Codex change records omit unrelated settings and credentials', () => {
  const original = '[mcp_servers.other.env]\nSECRET = "fake-private-value"\n'
  const { text, change } = addCodex(original, current)
  assert.ok(text.startsWith(original))
  assert.doesNotMatch(JSON.stringify(change), /fake-private-value|secret|token/i)
})

test('Codex validates the exact proposed file in an isolated home, with or without Sesswire', async t => {
  const { text, change } = addCodex('', current)
  for (const candidate of [text, removeCodex(text, change).text, 'invalid']) {
    const home = await mkdtemp(join(tmpdir(), 'sesswire-codex-validation-'))
    t.after(() => rm(home, { recursive: true, force: true }))
    let called = false
    const run = async (name, args, location) => {
      called = true
      assert.equal(name, 'codex')
      assert.deepEqual(args, ['--no-daemon', 'mcp', 'list', '--json'])
      assert.equal(location, home)
      assert.equal(await readFile(join(location, 'config.toml'), 'utf8'), candidate)
      if (candidate === 'invalid') throw new Error('fake-private-value')
      return candidate ? '[{"name":"sesswire"}]' : '[]'
    }
    const result = validateCodex({ text: candidate, home, run })
    if (candidate === 'invalid') await assert.rejects(result, error => /Codex/.test(error.message) && !error.message.includes('fake-private-value'))
    else await result
    assert.ok(called)
  }
})
