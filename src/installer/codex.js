import { writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { checkCodexStatusline } from '../adapters/codex/statusline.js'
import { isolated } from './plugins.js'

const key = 'mcp_servers.sesswire'
const flag = 'features.tui_extensions_statusline'
const provider = 'tui.status_line_provider'
const statusTool = { server: 'sesswire', tool: 'sesswire_statusline' }
const envVars = ['CODEX_HOME', 'CODEX_COMMAND', 'LOCALAPPDATA', 'XDG_DATA_HOME', 'SESSWIRE_URL', 'SESSWIRE_NAMESPACE']

// A fresh checkout has no node_modules. npm ci runs in the prepared release,
// and rollback may switch current to a release that predates this dependency.
const require = createRequire(import.meta.url)
let toml, parser
export function loadCodexToml(...releases) {
  if (parser) return
  for (const dir of [join(import.meta.dirname, '../..'), ...releases]) {
    const folder = join(dir, 'node_modules', 'toml')
    if (!existsSync(join(folder, 'package.json')) || require(join(folder, 'package.json')).version !== '4.3.0') continue
    toml = require(folder)
    parser = require(join(folder, 'lib/parser.js'))
    return
  }
}

// Keep toml pinned for its parser's source offsets. Use parsed keys, never a
// text search through a user's comments, strings or unrelated nested tables.
function declarations(text, target = key) {
  loadCodexToml()
  if (!parser) throw new Error('Missing Codex TOML parser. Run npm ci in the installer checkout and retry.')
  const [group, name] = target.split('.')
  const entries = []
  let nodes
  try { nodes = parser.parse(text) }
  catch { throw new Error('Cannot locate settings in Codex config.toml.') }
  let table = [], header, inline, dotted, value
  function visit(node, path) {
    if (path[0] !== group) return
    if (path[1] === name) {
      entries.push(node.offset)
      if (path.length === 2) value = node.value.offset
    }
    if (path.length === 1 && node.value.type === 'InlineTable') {
      inline = { at: node.value.offset + 1, empty: !node.value.value.length }
      for (const child of node.value.value) visit(child, [...path, ...child.key])
    }
  }
  for (const node of nodes) {
    if (node.type === 'Assign') {
      if (!table.length && node.key[0] === group && node.key.length > 1) dotted = true
      visit(node, [...table, ...node.key])
    } else {
      table = node.value
      if (table[0] !== group) continue
      if (table.length === 1) header = node.offset
      if (table[1] === name) entries.push(node.offset)
    }
  }
  return { entries, inline, header, dotted, value }
}

function render({ after, style, eol }) {
  const fields = Object.entries(after).map(([name, value]) => name + ' = ' + JSON.stringify(value).replaceAll('\x7f', '\\u007f'))
  if (style === 'section') return ['[' + key + ']', ...fields, ''].join(eol)
  return 'sesswire = { ' + fields.join(', ') + ' }' + (style === 'first' ? ', ' : '')
}

export function addCodex(text, current, after = {
  command: 'node', args: [join(current, 'src', 'adapters', 'codex-mcp.js')], env_vars: [...envVars]
}) {
  const { entries, inline } = declarations(text)
  if (entries.length) throw new Error('Codex configuration conflict at ' + key)
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const style = inline ? (inline.empty ? 'only' : 'first') : 'section'
  const separator = !inline && text && !text.endsWith('\n') ? eol : ''
  const change = { key, before: null, after, style, eol, separator }
  const at = inline?.at ?? text.length
  return { text: text.slice(0, at) + separator + render(change) + text.slice(at), change }
}

export function removeCodex(text, change) {
  // Codex can rewrite the whole file with LF on first launch (for example
  // when recording screen reader detection). Match our lines in that style
  // without normalizing the user's file or ignoring any other differences.
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  if (eol !== change.eol && (!text.includes('\r\n') || !/(?<!\r)\n/.test(text))) {
    change = { ...change, eol, separator: change.separator ? eol : '' }
  }
  if (change.key !== key) return removeSetting(text, change)
  const { entries } = declarations(text)
  const start = entries[0]
  const snippet = render(change)
  const end = start + snippet.length
  // An appended setting or subtable also changes the value of this server.
  // Keep the full entry so that those settings cannot leak into another table.
  if (start === undefined || !text.startsWith(snippet, start) || entries.some(i => i >= end)) return { text, modified: true }
  let tail = text.slice(end)
  let head = text.slice(0, start)
  if (change.style === 'only') tail = tail.replace(/^([ \t]*),/, '$1')
  if (change.separator && head.endsWith(change.separator) && (!tail || tail.startsWith(change.eol))) {
    head = head.slice(0, -change.separator.length)
  }
  return { text: head + tail, modified: false }
}

function literal(setting) {
  return setting === flag ? 'true' : '{ server = "sesswire", tool = "sesswire_statusline" }'
}

function addSetting(text, setting) {
  const { entries, value, inline, header, dotted } = declarations(text, setting)
  const [group, name] = setting.split('.')
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const change = { key: setting, before: null, after: setting === flag ? true : statusTool, eol }
  let at, snippet, length = 0
  if (entries.length) {
    // The native provider may be explicitly selected. Preserve its spelling,
    // including quote style, without recording comments or other settings.
    const raw = value !== undefined && /^(?:"(?:\\.|[^"\\\n])*"|'[^'\n]*')/.exec(text.slice(value))?.[0]
    if (setting !== provider || !raw || toml.parse(text).tui.status_line_provider !== 'default') throw new Error('Codex status line conflict')
    change.before = raw
    change.style = 'replace'
    at = value
    length = raw.length
    snippet = literal(setting)
  } else if (inline) {
    at = inline.at
    change.style = inline.empty ? 'only' : 'first'
    snippet = name + ' = ' + literal(setting) + (inline.empty ? '' : ', ')
  } else {
    if (header !== undefined) {
      change.style = 'field'
      const end = text.indexOf('\n', header)
      at = end === -1 ? text.length : end + 1
    } else if (dotted) {
      change.style = 'dotted'
      at = text.startsWith('\ufeff') ? 1 : 0
    } else {
      change.style = 'section'
      at = text.length
    }
    change.separator = at && !dotted && text[at - 1] !== '\n' ? eol : ''
    snippet = change.separator + (change.style === 'section' ? '[' + group + ']' + eol : '') +
      (dotted ? setting : name) + ' = ' + literal(setting) + eol
  }
  return { text: text.slice(0, at) + snippet + text.slice(at + length), change }
}

function removeSetting(text, change) {
  const { key, style, eol, separator } = change
  const { entries, header, value } = declarations(text, key)
  const changed = { text, modified: true }
  if (entries.length !== 1 || value === undefined) return changed
  const [group, name] = key.split('.')
  const expected = literal(key)
  if (style === 'replace') {
    if (!text.startsWith(expected, value)) return changed
    return { text: text.slice(0, value) + change.before + text.slice(value + expected.length), modified: false }
  }
  const inline = style === 'only' || style === 'first'
  const snippet = (style === 'dotted' ? key : name) + ' = ' + expected + (inline ? '' : eol)
  const start = entries[0]
  if (!text.startsWith(snippet, start)) return changed
  let head = text.slice(0, start)
  let tail = text.slice(start + snippet.length)
  if (inline) {
    if (tail.startsWith(', ')) tail = tail.slice(2)
    else if (/^\s*}/.test(tail)) head = head.replace(/,([ \t]*)$/, '$1')
    else if (tail.startsWith(',')) tail = tail.slice(1)
    else return changed
  } else {
    // A new user field in our table still needs its header. Never remove
    // a later comment, even when there are no other keys in the table.
    if (style === 'section' && header !== undefined && head.slice(header) === '[' + group + ']' + eol &&
        (!tail || tail.startsWith('['))) head = head.slice(0, header)
    if (separator && !tail && head.endsWith(separator)) head = head.slice(0, -separator.length)
  }
  return { text: head + tail, modified: false }
}

export function validCodexToml(text) {
  loadCodexToml()
  if (!toml) throw new Error('Missing Codex TOML parser. Run npm ci in the installer checkout and retry.')
  try { toml.parse(text); return true }
  catch { return false }
}

// A user may have changed the profile after an interrupted removal. Only
// reapply edits that can still be undone with the original registration.
export function restoreCodex(text, edits, removed, warn) {
  const mcp = edits.find(edit => edit.key === key)
  if (removed.includes(mcp)) {
    if (declarations(text).entries.length) {
      warnCodex(warn, 'the MCP entry changed')
      return text
    }
    const added = addCodex(text, null, mcp.after)
    if (removeCodex(added.text, mcp).text !== text) {
      warnCodex(warn, 'the MCP table changed')
      return text
    }
    text = added.text
  }
  const status = removed.filter(edit => edit !== mcp)
  if (!status.length) return text
  const { reasons } = preflight(text)
  if (reasons.length) {
    warnCodex(warn, reasons.join('; '))
    return text
  }
  try {
    if (removeCodex(text, mcp).modified) throw new Error('MCP changed')
    let candidate = text
    for (const edit of status) {
      const added = addSetting(candidate, edit.key)
      if (added.change.style !== edit.style || removeCodex(added.text, edit).text !== candidate) throw new Error('Setting changed')
      candidate = added.text
    }
    return candidate
  } catch {
    warnCodex(warn, 'a setting changed during recovery')
    return text
  }
}

export async function validateCodex({ text, home, run, original = false }) {
  await writeFile(join(home, 'config.toml'), text, { flag: 'wx', mode: 0o600 })
  try {
    const servers = JSON.parse(await run('codex', ['--no-daemon', 'mcp', 'list', '--json'], home))
    if (Array.isArray(servers) && (original || servers.some(server => server.name === 'sesswire') === Boolean(declarations(text).entries.length))) return
  } catch (error) {
    if (error.code === 'CODEX_CONFIG') {
      const where = error.location ? ':' + error.location : ''
      throw new Error('Codex rejected the ' + (original ? 'existing' : 'proposed') + ' config.toml' + where + '. Check this configuration.')
    }
    if (error.code) {
      const reason = error.code === 'ETIMEDOUT' ? 'timed out' : error.code === 'ENOENT' ? 'was not found' : 'could not run'
      throw Object.assign(new Error('Codex CLI ' + reason + ' in the isolated profile.'), { code: 'CODEX_CLI' })
    }
    // CLI output can include private settings.
  }
  throw new Error('Codex could not validate config.toml. Check the CLI and existing configuration.')
}

function preflight(text) {
  const { features, tui } = toml.parse(text)
  const { reason, missing } = checkCodexStatusline(tui)
  const enabled = features?.tui_extensions_statusline
  const reasons = []
  if (enabled === false) reasons.push('tui_extensions_statusline is explicitly false')
  const invalidTable = table => table !== undefined && Object.getPrototypeOf(table) !== null
  if (invalidTable(tui) || invalidTable(features) || (enabled !== undefined && typeof enabled !== 'boolean') || reason === 'invalid-items') {
    reasons.push('invalid [features] or [tui] settings')
  }
  if (reason === 'existing-provider') reasons.push('another status_line_provider is configured')
  if (missing.length) {
    const items = missing.map(item => /^[a-z][a-z0-9-]{0,63}$/.test(item) ? item : '(unrecognized item)')
    reasons.push('unsupported status_line items: ' + items.join(', '))
  }
  const settings = []
  if (enabled === undefined) settings.push(flag)
  if (!tui?.status_line_provider || tui.status_line_provider === 'default') settings.push(provider)
  return { reasons, settings }
}

export function warnCodex(warn, reason) {
  warn('Skipped Codex status line: ' + reason.replace(/\.$/, '') + '. Use sesswire_identity for existing sessions or sesswire_join to join manually.')
}

// Only edits from this invocation go into the transaction journal. In
// particular, rolling back a status-only upgrade must not remove the MCP.
export async function prepareCodex(file, current, previous, run, warn) {
  const validate = (text, original = false) => isolated(home => validateCodex({ text, home, run, original }))
  const owned = previous?.edits ?? []
  const hasStatus = owned.some(edit => edit.key !== key)
  if (file.text && !hasStatus) await validate(file.text, true)
  if (!previous) {
    const mcp = addCodex(file.text, current)
    file.text = mcp.text
    file.edits.push(mcp.change)
  }
  let candidate = file.text
  const edits = []
  let problem
  try {
    const { reasons, settings } = preflight(candidate)
    if (previous && (previous.statusLineChanged || !owned.some(edit => edit.key === key) || owned.some(edit => removeCodex(file.text, edit).modified) ||
        (hasStatus && settings.length))) reasons.push('a setting was changed or removed')
    problem = reasons.join('; ')
    if (!problem) {
      for (const setting of settings) {
        const added = addSetting(candidate, setting)
        candidate = added.text
        edits.push(added.change)
      }
    }
  } catch { problem = 'invalid or unsupported TOML settings' }
  if (!problem && candidate !== file.text) {
    try {
      await validate(candidate)
      file.text = candidate
      file.edits.push(...edits)
      return
    } catch (error) {
      if (error.code === 'CODEX_CLI') throw error
      problem = 'Codex could not validate the status line'
    }
  }
  if (!previous) await validate(file.text)
  if (problem) warnCodex(warn, problem)
}
