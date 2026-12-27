import { addressLine } from './address-line.js'

// Clean only router text. The original command may intentionally use SGR or OSC 8.
function plain(value) {
  if (typeof value !== 'string') return ''
  return value.slice(0, 4096)
    .replace(/(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g, '')
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, '')
}

function width(line) {
  // Budget two cells for non-ASCII nicknames. Claude clips each row at the edge.
  let cells = 0
  for (const char of line) cells += char.codePointAt(0) >= 0x2e80 ? 2 : 1
  return cells
}

export function createStatusLine() {
  let enabled = false
  let id, session, full, compact
  let revision = 0

  function render(event) {
    let output = event
    try {
      const { text, maxRows = Infinity, columns = Infinity } = event.props
      const original = text ?? ''
      const prefix = original && !original.endsWith('\n') ? original + '\n' : original
      const line = full && width(full) > columns ? compact : full
      if (line && width(line) <= columns && prefix.split('\n').length <= maxRows) {
        output = { ...event, props: { ...event.props, text: prefix + line } }
      }
    } catch { /* Pass through the original event unchanged. */ }
    return output
  }

  function publish(flags) {
    let line, short
    if (enabled) {
      try {
        const view = { session, ...flags }
        if (!id && !view.disconnected) line = short = '◌ SW 连接中'
        else {
          line = addressLine(id, view, plain)
          short = addressLine(id, view, () => '')
        }
      } catch { /* Do not keep a stale label if formatting fails. */ }
    }
    if (line === full && short === compact) return
    full = line
    compact = short
    revision++
  }

  return {
    render,
    get revision() { return revision },
    reset(interactive) {
      enabled = interactive
      id = session = undefined
      publish()
    },
    select(nativeId) {
      if (!enabled || id === nativeId) return
      id = nativeId
      session = undefined
      publish()
    },
    update(value) {
      if (!enabled || value?.nativeId !== id) return
      const { nativeId, nickname, shortcode, joined, left, online } = value
      session = { nativeId, nickname, shortcode, joined, left, online }
      publish()
    },
    fail(nativeId, conflict = false) {
      // An unaddressed failure only applies before a new ID has been selected.
      if (enabled && nativeId === id) publish({ disconnected: true, conflict })
    }
  }
}
