import { createSessionClient, readAutoJoin, reconnectDelay } from '../shared/session-client.js'
import { hasManagedDaemon } from './queue.js'

function usageCount(usage) {
  const total = usage?.total
  return [total?.total_input_tokens, total?.output_tokens, usage?.context?.used_tokens]
    .filter(n => Number.isSafeInteger(n) && n > 0).reduce((sum, n) => sum + n, 0)
}

// A displayed thread and tools addressed to that thread share a single client.
// Other, tool-only bindings are independent of the display's lifetime.
export function createCodexBindings({ env, enqueue, idleMs = 10_000, isDaemon = hasManagedDaemon, ...options }) {
  const threads = new Map()
  let firstId
  let display
  let timer
  let daemon
  let switching = Promise.resolve()
  let closed = false
  let closePromise

  function makeClient() {
    return createSessionClient({
      retryDelay: (attempt, conflict) => conflict ? 2000 : reconnectDelay(attempt, false),
      // Codex can kill the old MCP outright on /resume, without closing stdin.
      watchDisconnect: true, ...options, env, product: 'codex', enqueue, autoJoinOnTool: false,
      // Tool metadata can identify a child while observe or a retry is in flight.
      canAutoJoin: id => !threads.get(id).child,
      canResume: id => !threads.get(id).child,
      canClaim: id => {
        const thread = threads.get(id)
        return !thread.paused && (!thread.displayed || thread === display?.thread)
      }
    })
  }
  // Preserve synchronous configuration validation, even on a tool-only host.
  let initial = makeClient()

  function state(id) {
    if (!threads.has(id)) threads.set(id, { id, count: 0, activity: 0, paused: false, child: false, calls: 0 })
    return threads.get(id)
  }

  function client(thread) {
    if (!thread.client) {
      thread.client = initial ?? makeClient()
      initial = undefined
    }
    return thread.client
  }

  function release() {
    clearTimeout(timer)
    const old = display?.thread
    display = undefined
    if (old) retire(old)
  }

  function retire(thread) {
    if (!thread.client) return
    const retiring = thread.client
    thread.client = undefined
    switching = Promise.all([switching, retiring.close({ drain: true })]).then(() => {})
  }

  async function bind(view) {
    const thread = view.thread
    await switching
    if (closed || display !== view) return
    if (!view.activity) {
      daemon ??= Promise.resolve().then(isDaemon).catch(() => false)
      const ready = await daemon
      if (closed || display !== view) return
      if (!ready && !view.activity) {
        view.waiting = true
        return
      }
    }
    const autoJoin = firstId === thread.id && !thread.child && readAutoJoin(env, 'codex')
    await client(thread).start(thread.id, { autoJoin })
  }

  function read({ id, usage }, supported) {
    if (closed) return
    // An unsupported display still replaces the previous one. Release it
    // immediately, without creating a client or reserving firstId for this ID.
    if (display && (display.thread.id !== id || !supported)) release()
    if (!supported) return
    const thread = state(id)
    const count = usageCount(usage)
    if (count && count !== thread.count) {
      thread.activity++
      thread.paused = false
      thread.count = count
    }
    if (!display) {
      firstId ??= id
      thread.displayed = true
      display = { thread }
    }
    clearTimeout(timer)
    timer = setTimeout(release, idleMs)
    display.activity = thread.activity
    if (!display.started || (display.waiting && display.activity)) {
      display.started = true
      display.waiting = false
      const view = display
      // Let the MCP response writer run before any synchronous file reads,
      // even when a resumed thread can skip the daemon probe.
      setImmediate(() => { void bind(view).catch(() => { view.failed = true }) })
    }
    if (display.waiting || thread.paused) return { waiting: true }
    if (display.failed) return { disconnected: true }
    if (thread.client && !thread.client.snapshot) return { disconnected: true }
    return thread.client?.snapshot(id)
  }

  // Looking at the overview is not evidence that a rollout exists. Do not
  // start a client, resume claims, or extend the display's idle timeout.
  function overview(id, isChild) {
    if (closed) throw new Error('Sesswire adapter is closed')
    if (isChild) state(id).child = true
    const thread = threads.get(id)
    const view = display?.thread === thread ? display : undefined
    const snapshot = thread?.client?.snapshot?.(id)
    return {
      session: snapshot?.session?.nativeId === id ? snapshot.session : null,
      conflict: snapshot?.conflict,
      disconnected: snapshot?.retrying || view?.failed || (thread?.client && !thread.client.snapshot),
      waiting: thread?.paused || view?.waiting
    }
  }

  // A resume hook is only for a cold, tool-only thread. It is not proof of
  // queue readiness and must never revive a retired display or paused claim.
  async function resume(id, isChild) {
    const thread = state(id)
    thread.child ||= isChild
    await switching
    if (closed) throw new Error('Sesswire adapter is closed')
    if (thread.child || thread.displayed || thread.paused || thread.calls || thread.client) return
    await client(thread).resume(id)
  }

  async function call(id, isChild, name, args) {
    if (closed) throw new Error('Sesswire adapter is closed')
    const thread = state(id)
    thread.child ||= isChild
    thread.activity++
    thread.paused = false
    thread.calls++
    try {
      await switching
      if (closed) throw new Error('Sesswire adapter is closed')
      return await client(thread).callTool(id, name, args)
    } finally {
      thread.calls--
      if (!thread.calls && thread.displayed && display?.thread !== thread) retire(thread)
    }
  }

  function onRejection(id) {
    const thread = state(id)
    const before = thread.activity
    return () => { if (thread.activity === before) thread.paused = true }
  }

  function close() {
    if (closePromise) return closePromise
    closed = true
    clearTimeout(timer)
    closePromise = Promise.all([switching, initial?.close(), ...Array.from(threads.values(), t => t.client?.close())])
    return closePromise
  }

  return { read, overview, resume, call, onRejection, close }
}
