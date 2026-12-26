import assert from 'node:assert/strict'
import test from 'node:test'
import { addKey, readJson, removeKey } from '../../src/installer/json.js'

const marketplace = ['extraKnownMarketplaces', 'sesswire-local']
const plugin = ['enabledPlugins', 'sesswire@sesswire-local']
const source = { source: { source: 'directory', path: 'C:\\Sessions // current' } }

function install(original) {
  let text = original
  const changes = []
  for (const [keys, value] of [[marketplace, source], [plugin, true], [['experimental'], true]]) {
    const result = addKey(text, keys, value, { replace: true })
    text = result.text
    changes.push(JSON.parse(JSON.stringify(result.change)))
  }
  assert.deepEqual(readJson(text).extraKnownMarketplaces['sesswire-local'], source)
  assert.equal(readJson(text).enabledPlugins['sesswire@sesswire-local'], true)
  assert.equal(readJson(text).experimental, true)
  return { text, changes }
}

test('JSON product changes round-trip byte-for-byte, including BOM, JSONC, trailing commas and empty files', () => {
  for (const original of [
    '', '  \r\n', '{}', '{\r\n  \r\n}\r\n', '\uFEFF{ "theme" : "keep-me", "experimental" : false }',
    '{"enabledPlugins":{},"extraKnownMarketplaces":{"other":{}},"array":[1e5,null,false,{"a":"b"}]}',
    '{\r\n  // keep-me\r\n  "enabledPlugins": {"x@a": false, /* first */},\r\n  "experimental" : /* preserve */ false,\r\n}\r\n',
    '{ "extraKnownMarketplaces": { /* keep-me */ }, "x": ["//", "/*", "\\\"", "}",], } // tail'
  ]) {
    let { text, changes } = install(original)
    assert.doesNotMatch(JSON.stringify(changes), /keep-me|preserve|x@a/)
    for (const change of changes.reverse()) {
      const result = removeKey(text, change)
      assert.equal(result.modified, false)
      text = result.text
    }
    assert.equal(text, original)
  }
})

test('JSON edits preserve additions to generated objects and leave changed or missing keys alone', () => {
  const { text, change } = addKey('{}', plugin, true)
  const settings = readJson(text)
  settings.enabledPlugins.other = true
  settings.theme = 'changed'
  for (const plugins of [{ ...settings.enabledPlugins }, { other: true, 'sesswire@sesswire-local': true }]) {
    const edited = JSON.stringify({ ...settings, enabledPlugins: plugins }, null, 2)
    const result = removeKey(edited, change)
    assert.equal(result.modified, false)
    assert.deepEqual(JSON.parse(result.text), { enabledPlugins: { other: true }, theme: 'changed' })
  }
  for (const edited of [text.replace('true', 'false'), '{}', '{"enabledPlugins":null}', '']) {
    assert.deepEqual(removeKey(edited, change), { text: edited, modified: true })
  }
  const market = addKey('', marketplace, source)
  const edited = market.text.replace('current', 'previous')
  assert.deepEqual(removeKey(edited, market.change), { text: edited, modified: true })
})

test('JSON conflicts and malformed or ambiguous input fail without disclosing user values', () => {
  for (const text of ['{"enabledPlugins":false}', '{"enabledPlugins":{"sesswire@sesswire-local":true}}', '{"enabledPlugins":{"sesswire@sesswire-local":null}}']) {
    assert.throws(() => addKey(text, plugin, true), /conflict/i)
  }
  assert.throws(() => addKey('{"experimental":true}', ['experimental'], true, { replace: true }), /conflict/i)
  assert.throws(() => addKey('{"experimental":false}', ['experimental'], true), /conflict/i)
  for (const text of ['[1]', '{"x":1,"\\u0078":2}', '{"x":01}', '{"x":,}', '{"x":1} true', '/*', '{"x": "keep-me}']) {
    assert.throws(() => readJson(text), error => /json/i.test(error.message) && !error.message.includes('keep-me'))
  }
  assert.deepEqual(readJson('{"__proto__": {"x": 1}}'), JSON.parse('{"__proto__": {"x": 1}}'))
})
