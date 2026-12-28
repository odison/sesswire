// Runs in the OpenCode Desktop window VM. This entry never reads credentials.
const { defineWindow } = require('@opencode/plugin')
module.exports = defineWindow(ctx => {
  const { Sessions, Tabs, Server, Servers, Process } = ctx.services
  const helper = Process.Spawn(SESSWIRE_HELPER_SPEC)
  const roots = new Map()
  let ready = false, disposed = false, epoch = 0, tail = ''

  function send(frame) {
    if (disposed || !ready) return
    if (!helper.Write(JSON.stringify(frame) + '\n')) helper.Kill()
  }
  function local(session) {
    return session?.serverId === 'local' && /^ses_[a-zA-Z0-9]{1,252}$/.test(session.id) &&
      typeof session.directory === 'string' && session.directory.length > 0
  }
  function sync() {
    if (disposed) return
    const connected = Servers.Endpoint('local')?.sameMachine === true
    const route = Sessions.Routed()
    const active = connected && local(route) ? route : null
    const tabs = Tabs.List()
    for (const [id, root] of roots) {
      const session = connected && Sessions.Get(id, 'local')
      const showing = active && (active.id === id || active.parentId === id)
      if (local(session) && !session.parentId && session.directory === root.directory &&
          (showing || tabs.some(tab => tab.server === 'local' && tab.kind === 'session' &&
            tab.sessionId === id && tab.directory === root.directory))) continue
      roots.delete(id)
      send({ type: 'close', ...root })
    }
    // Restoring a list of tabs is not a visit. A child can retain its parent
    // but can never acquire the parent's identity or a binding of its own.
    if (!active || active.parentId || roots.has(active.id)) return
    const session = Sessions.Get(active.id, 'local')
    if (!local(session) || session.parentId || session.directory !== active.directory) return
    const root = { id: active.id, directory: active.directory, epoch: ++epoch }
    roots.set(root.id, root)
    send({ type: 'open', ...root })
  }
  async function inspect(directory, probe) {
    const response = await Server.RpcAsync('sesswire', 'inspect', { probe },
      { server: 'local', directory, timeout: 2 })
    const output = response.status === 200 && response.json?.output
    if (output && output.probe === probe && typeof output.instance === 'string') return output
  }
  function current(frame) {
    sync()
    const root = roots.get(frame.sessionID)
    return !disposed && root && root.directory === frame.directory && root.epoch === frame.epoch && Date.now() < frame.expires
  }
  async function handle(frame) {
    const { key, directory, type } = frame
    const reply = { type: 'result', key }
    try {
      if (type === 'inspect') {
        sync()
        if (![...roots.values()].some(root => root.directory === directory)) return send(reply)
        reply.result = await inspect(directory, frame.probe)
      } else if (type === 'prompt') {
        const { sessionID, id, text } = frame
        // A service can be replaced while the pipe is in flight. Retry only
        // the read, never the POST. Recheck the tab after every await.
        reply.skipped = true
        if (!/^msg_[a-f0-9]{26}$/.test(id) || typeof text !== 'string') return send(reply)
        let proof
        while (current(frame) && !proof) {
          try { proof = await inspect(directory, key) } catch {}
          if (!proof) await task.wait(0.1)
        }
        if (!proof || proof.instance !== frame.instance || !current(frame)) return send(reply)
        delete reply.skipped
        const response = await Server.RequestAsync('POST', '/api/session/' + sessionID + '/prompt',
          { id, text, delivery: 'queue' }, { server: 'local', directory, timeout: 8 })
        if (response.status === 200) reply.result = response.json?.data
      }
    } catch { /* Never forward raw host errors or retry a submission. */ }
    send(reply)
  }
  helper.Output.Connect((stream, chunk) => {
    if (disposed || stream !== 'stdout') return
    try {
      const lines = (tail + chunk).split('\n')
      tail = lines.pop()
      if (tail.length > 262144) return helper.Kill()
      for (const line of lines) {
        if (line.length > 262144) return helper.Kill()
        const frame = JSON.parse(line)
        if (frame.type === 'ready' && !ready) {
          ready = true
          for (const root of roots.values()) send({ type: 'open', ...root })
        } else if (ready) task.spawn(() => handle(frame))
      }
    } catch { helper.Kill() }
  })
  helper.Exited.Connect(() => { disposed = true; roots.clear() })
  ctx.Disposing.Connect(() => {
    if (disposed) return
    disposed = true
    roots.clear()
    helper.Write('', true)
  })
  Sessions.RoutedChanged.Connect(sync)
  Sessions.Changed.Connect(sync)
  Tabs.Changed.Connect(sync)
  Servers.Changed.Connect(sync)
  sync()
})
