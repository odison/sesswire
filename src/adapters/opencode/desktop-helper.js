// One non-detached Node process per Desktop window. Only the private pipes
// carry window events and the two native calls required by createBindings.
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { createBindings } from './window.js'
import { notSubmitted } from './delivery.js'

const groups = new Map()
const pending = new Map()
const limit = 256 * 1024
let stopped = false

function request(frame, signal) {
  if (stopped || signal.aborted || pending.size >= 128 || process.stdout.writableLength > limit) throw notSubmitted
  const key = randomUUID()
  const line = JSON.stringify({ ...frame, key }) + '\n'
  if (Buffer.byteLength(line) > limit) throw notSubmitted
  return new Promise((resolve, reject) => {
    const abort = () => finish({})
    function finish(reply) {
      pending.delete(key)
      signal.removeEventListener('abort', abort)
      if (reply.skipped) reject(notSubmitted)
      else if (!reply.result) reject(new Error('opencode-desktop-unavailable'))
      else resolve(reply.result)
    }
    pending.set(key, finish)
    signal.addEventListener('abort', abort, { once: true })
    process.stdout.write(line)
  })
}

function workspace(directory) {
  const roots = new Map()
  const visible = id => roots.has(id)
  const client = {
    rpc: () => ({ inspect({ probe }, { signal }) {
      return request({ type: 'inspect', directory, probe }, signal)
    } }),
    session: { prompt({ sessionID, id, text }, { signal }) {
      // Preflight uses at most 90% of the shared ten-second observation window.
      // A suspended GUI must never dispatch this work after that window expires.
      return request({ type: 'prompt', directory, epoch: roots.get(sessionID), sessionID, id, text,
        expires: Date.now() + 900 }, signal)
    } }
  }
  const bindings = createBindings({ client, root: visible, visible, showing: visible,
    visit(opened) { for (const id of roots.keys()) opened.add(id) }
  }, { displayName: 'OpenCode Desktop', projectPath: directory })
  return { roots, bindings }
}

function receive(frame) {
  const { type, directory, id, epoch } = frame
  if (type === 'result') return pending.get(frame.key)?.(frame)
  if (type !== 'open' && type !== 'close' || typeof directory !== 'string' || !isAbsolute(directory) ||
      typeof id !== 'string' || !/^ses_[a-zA-Z0-9]{1,252}$/.test(id) || !Number.isSafeInteger(epoch)) return
  let group = groups.get(directory)
  if (type === 'open') {
    if (!group) groups.set(directory, group = workspace(directory))
    group.roots.set(id, epoch)
  } else {
    if (group?.roots.get(id) !== epoch) return
    group.roots.delete(id)
  }
  group.bindings.update()
  if (group.roots.size) void group.bindings.refresh()
}

const timer = setInterval(() => {
  for (const [directory, { roots, bindings }] of groups) {
    if (roots.size) void bindings.refresh()
    else if (bindings.idle()) {
      groups.delete(directory)
      void bindings.close()
    }
  }
}, 2000)

function stop() {
  if (stopped) return
  stopped = true
  clearInterval(timer)
  process.stdin.destroy()
  for (const finish of pending.values()) finish({})
  for (const { bindings } of groups.values()) void bindings.close()
  groups.clear()
}

let tail = ''
process.stdin.setEncoding('utf8').on('data', chunk => {
  try {
    const lines = (tail + chunk).split('\n')
    tail = lines.pop()
    if (tail.length > limit) return stop()
    for (const line of lines) {
      if (line.length > limit) return stop()
      receive(JSON.parse(line))
    }
  } catch { stop() }
}).on('end', stop).on('error', stop)
process.stdout.on('error', stop)
process.stdout.write('{"type":"ready"}\n')
