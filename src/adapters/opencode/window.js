import { createSessionClient } from '../session-client.js'
import { connectWindow } from './channel.js'
import { readEndpoint } from './discovery.js'
import { directory, inspectService } from './service.js'
import { deliver } from './delivery.js'

export function createWindow({ ui, data, client }, { env = process.env, ...options } = {}) {
  const opened = new Set()
  const entries = new Map()
  const closing = new Set()
  let link, checking, closed = false

  function root(id) {
    const session = data.session.get(id)
    return session?.id === id && !session.parentID && data.session.root(id) === id
  }
  function visible(id) {
    const route = ui.router.current()
    return (route.type === 'session' && data.session.root(route.sessionID) === id) ||
      (ui.tabs.enabled() && ui.tabs.list().some(tab => tab.sessionID === id))
  }
  function current(entry, binding) {
    return !closed && link?.channel.connected && entries.get(entry.id) === entry &&
      entry.binding === binding && root(entry.id) && visible(entry.id)
  }
  function stop(entry) {
    entries.delete(entry.id)
    const { channel } = entry.link
    if (channel.connected) channel.release(entry.binding ?? { nativeId: entry.id })
    // Do not let close() abort observation of a prompt already submitted. The
    // shared client's timeout still bounds this wait and records unknown.
    const done = (async () => {
      if (entry.draining) await entry.draining
      await entry.client.close()
    })()
    closing.add(done)
    void done.finally(() => closing.delete(done))
  }
  function lose(connection) {
    if (!connection || link !== connection) return
    link = undefined
    for (const entry of entries.values()) stop(entry)
    connection.channel.close()
  }
  async function verify(connection) {
    try {
      if (connection === link && await inspectService(client) === connection.instance && connection === link && connection.channel.connected) return true
    } catch { /* No proof of service continuity. */ }
    lose(connection)
    return false
  }
  async function handle(frame) {
    const entry = entries.get(frame.nativeId)
    const binding = entry?.binding
    if (!binding || binding.bindingId !== frame.bindingId || binding.generation !== frame.generation ||
        !await verify(entry.link) || !current(entry, binding)) throw new Error('opencode-stale-window')
    try { return await entry.client.callTool(entry.id, frame.name, frame.args) }
    catch (error) {
      if (error.message === 'invalid-identity') throw new Error('router-upgrade-required')
      throw error
    }
  }
  function start(id) {
    const entry = { id, link }
    const { channel } = link
    entries.set(id, entry)
    let problem = 'router-unavailable'
    function observed(session) {
      if (entries.get(id) !== entry || !session.bindingId || session.nativeId !== id) return
      if (entry.binding?.bindingId === session.bindingId && entry.binding.generation === session.generation) return
      const binding = { nativeId: id, bindingId: session.bindingId, generation: session.generation }
      entry.binding = binding
      entry.ready = (async () => {
        if (!await verify(entry.link) || !current(entry, binding)) return false
        try { return await channel.bind(binding) }
        catch { lose(entry.link); return false }
      })()
    }
    async function enqueue(nativeId, text, signal, messageId) {
      const binding = entry.binding
      if (nativeId !== id || !binding || !await entry.ready || !await verify(entry.link) || !current(entry, binding)) {
        return { outcome: 'failed', evidence: 'opencode-stale-window' }
      }
      return deliver({ client, nativeId, text, signal, messageId, current: () => current(entry, binding) })
    }
    try {
      entry.client = createSessionClient({ ...options, env, product: 'opencode', displayName: 'OpenCode CLI',
        projectPath: process.cwd(), watchDisconnect: true, onObserved: observed,
        onWarning: () => { problem = 'router-config-invalid' },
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
    if (closed) return
    const route = ui.router.current()
    if (route.type === 'session' && root(route.sessionID)) opened.add(route.sessionID)
    for (const id of opened) {
      if (!visible(id)) opened.delete(id)
      if (!opened.has(id) || !root(id)) {
        if (entries.has(id)) stop(entries.get(id))
      } else if (link?.channel.connected && !entries.has(id)) start(id)
    }
  }
  async function check() {
    if (link) {
      if (await verify(link)) update()
      return
    }
    const instance = await inspectService(client)
    const endpoint = await readEndpoint(directory(env), instance)
    if (closed) return
    const connection = { instance }
    connection.channel = await connectWindow(endpoint, handle, () => lose(connection))
    if (closed) return connection.channel.close()
    link = connection
    if (await verify(connection)) update()
  }
  function refresh() {
    if (!closed && !checking) checking = check().catch(() => lose(link)).finally(() => { checking = undefined })
    return checking
  }
  async function close() {
    closed = true
    lose(link)
    await checking
    await Promise.all(closing)
  }
  return { update, refresh, close }
}
