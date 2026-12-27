import { isDeepStrictEqual } from 'node:util'

// Keep source ranges so edits never have to reserialize unrelated settings.
// Copilot admits comments and trailing commas. The product still validates the result.
function parse(text) {
  const trivia = /(?:[ \r\n\t]|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)*/y
  const scalar = /"(?:[^"\\]|\\.)*"|[-.\d+Ee]+|true|false|null/y
  let pos = text.startsWith('\uFEFF') ? 1 : 0
  function invalid() { throw new Error('Invalid or ambiguous product JSON') }
  function skip() {
    trivia.lastIndex = pos
    trivia.exec(text)
    pos = trivia.lastIndex
  }
  function literal() {
    scalar.lastIndex = pos
    const match = scalar.exec(text)
    if (!match) invalid()
    pos = scalar.lastIndex
    try { return JSON.parse(match[0]) } catch { invalid() }
  }
  function read() {
    skip()
    const start = pos
    if (text[pos] !== '{' && text[pos] !== '[') return { start, value: literal(), end: pos }
    const object = text[pos++] === '{'
    const close = object ? '}' : ']'
    const members = object ? new Map() : null
    const array = []
    let previous = -1
    skip()
    while (text[pos] !== close) {
      const first = pos
      let key
      if (object) {
        key = literal()
        if (typeof key !== 'string' || members.has(key)) invalid()
        skip()
        if (text[pos++] !== ':') invalid()
      }
      const child = read()
      skip()
      const comma = text[pos] === ',' ? pos++ : -1
      if (object) members.set(key, { first, child, previous, comma })
      else array.push(child.value)
      if (comma < 0) break
      previous = comma
      skip()
    }
    if (text[pos++] !== close) invalid()
    const value = object ? Object.fromEntries(Array.from(members, ([key, item]) => [key, item.child.value])) : array
    return { start, value, members, end: pos }
  }
  skip()
  if (pos === text.length) return { empty: true, value: {} }
  const root = read()
  skip()
  if (!root.members || pos !== text.length) invalid()
  return root
}

export function readJson(text) { return parse(text).value }

// Preserve the exact string literal (including escape spelling) without storing
// an executable command in integrations.json or in a transaction manifest.
export function jsonString(text, keys) {
  let node = parse(text)
  for (const key of keys) node = node?.members?.get(key)?.child
  if (typeof node?.value !== 'string') return
  return { value: node.value, raw: text.slice(node.start, node.end),
    replace: literal => text.slice(0, node.start) + literal + text.slice(node.end) }
}

export function addKey(text, keys, value, { replace = false } = {}) {
  if (!keys.length || keys.some(key => typeof key !== 'string') || value === undefined) throw new Error('Invalid JSON edit')
  let parent = parse(text)
  const change = { keys, before: null, after: value, createdAt: keys.length, empty: !!parent.empty }
  if (parent.empty) {
    // Separate a comment-only file from the new object even if it ends in //.
    text += text ? '\n{}' : '{}'
    parent = parse(text)
  }
  for (const [i, key] of keys.entries()) {
    if (!parent.members) throw new Error('Product JSON key conflict')
    const item = parent.members.get(key)
    if (!item) {
      change.createdAt = i
      const at = parent.start + 1
      const gap = /^[ \r\n\t]*/.exec(text.slice(at))[0]
      change.pad = parent.members.size ? gap : gap.includes('\n') ? gap + '  ' : ''
      const nested = keys.slice(i + 1).reduceRight((child, name) => ({ [name]: child }), value)
      const field = JSON.stringify(key) + ': ' + JSON.stringify(nested) + (parent.members.size ? ',' : '')
      return { text: text.slice(0, at) + change.pad + field + text.slice(at), change }
    }
    parent = item.child
  }
  // Do not adopt a pre-existing entry even when its current value matches.
  if (!replace || parent.value !== false || value !== true) throw new Error('Product JSON key conflict')
  change.before = false
  return { text: text.slice(0, parent.start) + 'true' + text.slice(parent.end), change }
}

export function removeKey(text, change) {
  const { keys, before, after, createdAt, empty, pad } = change
  let parent = parse(text)
  const path = []
  for (const key of keys) {
    const item = parent.members?.get(key)
    if (!item) return { text, modified: true }
    path.push(item)
    parent = item.child
  }
  if (!isDeepStrictEqual(parent.value, after)) return { text, modified: true }
  if (createdAt === keys.length) {
    return { text: text.slice(0, parent.start) + JSON.stringify(before) + text.slice(parent.end), modified: false }
  }
  // Prune generated ancestors only while their original contents are intact.
  let i = keys.length - 1
  while (i > createdAt) {
    const { child } = path[i - 1]
    if (child.members.size !== 1 || text.slice(child.start, child.end) !== JSON.stringify(child.value)) break
    i--
  }
  const { first, child, previous, comma } = path[i]
  const start = i === createdAt && pad && text.slice(first - pad.length, first) === pad ? first - pad.length : first
  let left = text.slice(0, start)
  let right = text.slice(child.end)
  if (comma >= 0) right = text.slice(child.end, comma) + text.slice(comma + 1)
  else if (previous >= 0) left = text.slice(0, previous) + text.slice(previous + 1, start)
  text = left + right
  if (empty && text.endsWith('{}') && parse(text.slice(0, -2)).empty) text = text.slice(0, -2).replace(/\n$/, '')
  return { text, modified: false }
}
