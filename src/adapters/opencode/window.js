import { setTimeout as delay } from 'node:timers/promises'
import { createSessionClient, reconnectDelay } from '../shared/session-client.js'
import { connectWindow } from './channel.js'
import { readEndpoint } from './discovery.js'
import { directory, inspectService, within } from './service.js'
import { deliver } from './delivery.js'

export function createWindow({ ui, data, client }, options) {
  function root(id) {
    const session = data.session.get(id)
    return session?.id === id && !session.parentID && data.session.root(id) === id
  }
  function showing(id) {
    const route = ui.router.current()
    return route.type === 'session' && data.session.root(route.sessionID) === id
  }
  function visible(id) {
    return showing(id) || (ui.tabs.enabled() && ui.tabs.list().some(tab => tab.sessionID === id))
  }
  return createBindings({ client, root, showing, visible, visit(opened) {
    const route = ui.router.current()
    if (route.type === 'session' && root(route.sessionID)) opened.add(route.sessionID)
  } }, options)
}

// A Desktop window can have several workspaces, each with its own service plugin.
export function createBindings({ client, root, showing, visible, visit, queueClient = () => client }, {
  env = process.env, queueTimeoutMs = 10000, displayName = 'OpenCode CLI', projectPath = process.cwd(), ...options
} = {}) {
  const opened = new Set()
  const entries = new Map()
  const closing = new Map()
  const shutdown = new AbortController()
  let link, checking

  function current(entry, binding) {
    return !shutdown.signal.aborted && entry.link === link && link?.channel.connected && entries.get(entry.id) === entry &&
      entry.binding === binding && root(entry.id) && visible(entry.id)
  }
  function stop(entry) {
    entries.delete(entry.id)
    entry.stop.abort()
    const { channel } = entry.link
    if (channel.connected) channel.release(entry.binding ?? { nativeId: entry.id })
    if (!entry.client) return // Reopened and closed again while waiting for the previous owner.
    // Do not let close() abort observation of a prompt already submitted. The
    // shared client's timeout still bounds this wait and records unknown.
    const done = (async () => {
      if (entry.draining) await entry.draining
      await entry.client.close()
    })()
    closing.set(entry.id, done)
    void done.finally(() => closing.delete(entry.id))
  }
  function lose(connection) {
    if (!connection || link !== connection) return
    link = undefined
    for (const entry of entries.values()) stop(entry)
    connection.channel.close()
  }
  async function verify(connection, deadline) {
    // A missed probe proves neither continuity nor replacement. Refresh can
    // wait for its next tick. An active operation retries only its inspection.
    while (connection === link && connection.channel.connected && !deadline?.aborted) {
      let instance
      try { instance = await inspectService(client, deadline ?? shutdown.signal) }
      catch {
        if (!deadline || deadline.aborted) return false
        await delay(100, undefined, { signal: deadline }).catch(() => {})
        continue
      }
      if (instance !== connection.instance) lose(connection)
      return connection === link && connection.channel.connected && !deadline?.aborted
    }
    return false
  }
  function register(entry) {
    const binding = entry.binding
    if (entry.ready || !binding) return
    entry.ready = (async () => {
      const deadline = AbortSignal.any([entry.stop.signal, AbortSignal.timeout(5500)])
      if (!await verify(entry.link, deadline) || !current(entry, binding)) return false
      try { return await entry.link.channel.bind(binding) }
      catch { return false }
    })()
    void entry.ready.then(ok => {
      if (!ok && entry.binding === binding) entry.ready = undefined // Retry on refresh.
    })
  }
  async function handle(frame) {
    const entry = entries.get(frame.nativeId)
    const binding = entry?.binding
    if (!binding || binding.bindingId !== frame.bindingId || binding.generation !== frame.generation ||
        !current(entry, binding)) throw new Error('opencode-stale-window')
    const deadline = AbortSignal.any([entry.stop.signal, AbortSignal.timeout(5500)])
    const verified = await verify(entry.link, deadline)
    if (!current(entry, binding)) throw new Error('opencode-stale-window')
    if (!verified) throw new Error('opencode-instance-unavailable')
    try { return await entry.client.callTool(entry.id, frame.name, frame.args) }
    catch (error) {
      if (error.message === 'invalid-identity') throw new Error('router-upgrade-required')
      throw error
    }
  }
  async function start(id) {
    const entry = { id, link, stop: new AbortController() }
    const { channel } = link
    entries.set(id, entry)
    // A second observe before the old client's offline acknowledgement would
    // cause a full conflict backoff, even for a single window.
    const previous = closing.get(id)
    if (previous) {
      entry.reopening = showing(id)
      channel.problem(id, 'active-runtime-binding')
      await previous
      const deadline = AbortSignal.any([entry.stop.signal, AbortSignal.timeout(5500)])
      if (!current(entry) || !await verify(entry.link, deadline) || !current(entry)) {
        if (entries.get(id) === entry) stop(entry)
        return
      }
      entry.reopening = false
    }
    let problem = 'router-unavailable'
    function observed(session) {
      if (entries.get(id) !== entry || !session.bindingId || session.nativeId !== id) return
      if (entry.binding?.bindingId === session.bindingId && entry.binding.generation === session.generation) return
      entry.binding = { nativeId: id, bindingId: session.bindingId, generation: session.generation }
      entry.ready = undefined
      register(entry)
    }
    async function enqueue(nativeId, text, signal, messageId) {
      const binding = entry.binding
      const stale = { outcome: 'failed', evidence: 'opencode-stale-window' }
      if (nativeId !== id || !binding || !current(entry, binding)) return stale
      // Finish preflight before the shared client's queue-observation timeout.
      // Only a prompt that has actually started can have an unknown outcome.
      const budget = Math.floor(queueTimeoutMs * 0.9)
      const expires = Date.now() + budget
      const deadline = AbortSignal.any([signal, entry.stop.signal, AbortSignal.timeout(budget)])
      register(entry)
      const ready = await within(deadline, () => entry.ready).catch(() => false)
      const verified = ready && await verify(entry.link, deadline)
      if (!current(entry, binding)) return stale
      if (!verified || deadline.aborted) return { outcome: 'failed', evidence: 'opencode-instance-unavailable' }
      return deliver({ client: queueClient(entry.link.instance, expires), nativeId, text, signal, messageId,
        current: () => current(entry, binding) })
    }
    try {
      entry.client = createSessionClient({ ...options, env, queueTimeoutMs, product: 'opencode', displayName,
        projectPath, watchDisconnect: true, onObserved: observed,
        onWarning: () => { problem = 'router-config-invalid' },
        retryDelay(attempt, conflict) {
          if (conflict) problem = 'active-runtime-binding'
          return (options.retryDelay ?? reconnectDelay)(attempt, conflict)
        },
        async fetchImpl(url, init) {
          const response = await (options.fetchImpl ?? fetch)(url, init)
          if (url.endsWith('/observe') && response.status === 400) problem = 'router-upgrade-required'
          return response
        },
        enqueue(nativeId, text, signal, messageId) {
          const result = enqueue(nativeId, text, signal, messageId)
          entry.draining = new Promise(resolve => {
            const finish = () => { signal.removeEventListener('abort', finish); setTimeout(resolve, 0) }
            if (signal.aborted) finish()
            else signal.addEventListener('abort', finish, { once: true })
            void result.then(finish, finish)
          })
          return result
        }
      })
      void entry.client.start(id, { autoJoin: false }).then(session => {
        if (!session && entries.get(id) === entry && channel.connected) channel.problem(id, problem)
      })
    } catch {
      entries.delete(id)
      channel.problem(id, 'router-config-invalid')
    }
  }
  function update() {
    if (shutdown.signal.aborted) return
    visit(opened)
    for (const id of opened) {
      const entry = entries.get(id)
      // A tab alone can retain an existing owner, but cannot finish a
      // foreground reopen that the user abandoned during the old close.
      if (!visible(id) || (entry?.reopening && !showing(id))) opened.delete(id)
      if (!opened.has(id) || !root(id)) {
        if (entry) stop(entry)
      } else if (link?.channel.connected) {
        if (entry) register(entry)
        else void start(id)
      }
    }
  }
  async function check() {
    if (link) {
      if (await verify(link)) update()
      return
    }
    const instance = await inspectService(client, shutdown.signal)
    const endpoint = await readEndpoint(directory(env), instance, shutdown.signal)
    if (shutdown.signal.aborted) return
    const connection = { instance }
    connection.channel = await connectWindow(endpoint, handle, () => lose(connection))
    if (shutdown.signal.aborted) return connection.channel.close()
    link = connection
    if (await verify(connection)) update()
  }
  function refresh() {
    if (!shutdown.signal.aborted && !checking) checking = check().catch(() => {}).finally(() => { checking = undefined })
    return checking
  }
  async function close() {
    shutdown.abort()
    lose(link)
    await checking
    await Promise.all(closing.values())
  }
  return { update, refresh, close, idle: () => !entries.size && !closing.size }
}
