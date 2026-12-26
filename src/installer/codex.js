import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const key = 'mcp_servers.sesswire'
const envVars = ['CODEX_HOME', 'CODEX_COMMAND', 'LOCALAPPDATA', 'XDG_DATA_HOME', 'SESSWIRE_URL', 'SESSWIRE_NAMESPACE']

// Locate declarations without rewriting the surrounding TOML. Quoted strings
// (including multiline strings) and comments can contain apparent headers.
function declarations(text) {
  const tokens = [...text.matchAll(/"""(?:\\[\s\S]|(?!""")[^\\])*"{3,5}|'''[\s\S]*?'{3,5}|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|#[^\n]*|[\w-]+|[^ \t\r\ufeff]/g)]
    .filter(match => !match[0].startsWith('#'))
  const entries = []
  let inline, table = [], i = 0
  const peek = () => tokens[i]?.[0]
  function readKey() {
    const names = []
    while (i < tokens.length) {
      const part = tokens[i++][0]
      if (part.startsWith('"')) {
        try { names.push(JSON.parse(part.replace(/\\U0000([\da-fA-F]{4})/g, '\\u$1'))) }
        catch { throw new Error('Invalid Codex TOML key') }
      } else names.push(part.startsWith("'") ? part.slice(1, -1) : part)
      if (peek() !== '.') break
      i++
    }
    return names
  }
  while (i < tokens.length) {
    if (peek() === '\n') { i++; continue }
    const position = tokens[i].index
    const header = peek() === '['
    if (header) {
      i++
      if (peek() === '[') i++
      table = readKey()
    }
    const path = header ? table : [...table, ...readKey()]
    if (path[0] === 'mcp_servers' && path[1] === 'sesswire') entries.push(position)
    if (peek() === '=') i++
    // Inline tables are closed to later [table.child] declarations. Insert
    // before the first existing server and ignore any nested args or env.
    const parent = !header && path.length === 1 && path[0] === 'mcp_servers' && peek() === '{'
    if (parent) inline = { at: tokens[i].index + 1, empty: tokens[i + 1]?.[0] === '}' }
    let depth = 0
    while (i < tokens.length) {
      const token = tokens[i++][0]
      if (token === '\n' && !depth) break
      if (header) continue
      if (token === '{' || token === '[') depth++
      if (token === '}' || token === ']') depth--
      if (parent && depth === 1 && (token === '{' || token === ',') && peek() !== '}') {
        const start = tokens[i]?.index
        if (readKey()[0] === 'sesswire') entries.push(start)
      }
    }
  }
  return { entries, inline }
}

function render({ after, style, eol }) {
  const fields = Object.entries(after).map(([name, value]) => name + ' = ' + JSON.stringify(value).replaceAll('\x7f', '\\u007f'))
  if (style === 'section') return ['[' + key + ']', ...fields, ''].join(eol)
  return 'sesswire = { ' + fields.join(', ') + ' }' + (style === 'first' ? ', ' : '')
}

export function addCodex(text, current) {
  const { entries, inline } = declarations(text)
  if (entries.length) throw new Error('Codex configuration conflict at ' + key)
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const after = { command: 'node', args: [join(current, 'src', 'adapters', 'codex-mcp.js')], env_vars: [...envVars] }
  const style = inline ? (inline.empty ? 'only' : 'first') : 'section'
  const separator = !inline && text && !text.endsWith('\n') ? eol : ''
  const change = { key, before: null, after, style, eol, separator }
  const at = inline?.at ?? text.length
  return { text: text.slice(0, at) + separator + render(change) + text.slice(at), change }
}

export function removeCodex(text, change) {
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

export async function validateCodex({ text, home, run }) {
  await writeFile(join(home, 'config.toml'), text, { flag: 'wx', mode: 0o600 })
  try {
    const servers = JSON.parse(await run('codex', ['--no-daemon', 'mcp', 'list', '--json'], home))
    if (servers.some(server => server.name === 'sesswire') === Boolean(declarations(text).entries.length)) return
  } catch { /* CLI output can include private settings. */ }
  throw new Error('Codex could not validate config.toml. Check the CLI and existing configuration.')
}
