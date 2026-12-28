// Runs in the OpenCode Desktop window VM. This entry never reads credentials.
const { defineWindow } = require('@opencode/plugin')
module.exports = defineWindow(ctx => {
  const { Sessions, Tabs, Server, Servers, Process } = ctx.services
  const helper = Process.Spawn(SESSWIRE_HELPER_SPEC)
  const visited = new Map()
  const roots = new Map()
  let ready = false, disposed = false, epoch = 0, tail = ''
  // A different local server can expose the same directory and tab IDs.
  // Check this counter after the outer await, where the proof is consumed.
  let serverEpoch = 0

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
    const active = local(route) ? route : null
    // Restoring a list of tabs is not a visit. A child can retain its parent
    // but can never acquire the parent's identity or a binding of its own.
    if (connected && active && !active.parentId) visited.set(active.id, active.directory)
    const tabs = new Map(Tabs.List().filter(tab => tab.server === 'local' && tab.kind === 'session')
      .map(tab => [tab.sessionId, tab.directory]))
    for (const [id, directory] of visited) {
      const showing = active && (active.id === id || active.parentId === id)
      const session = connected && Sessions.Get(id, 'local')
      // A temporarily absent server or missing session snapshot suspends the
      // binding, but only a closed tab or changed identity forgets the visit.
      if ((!showing && tabs.get(id) !== directory) || (session &&
          (!local(session) || session.id !== id || session.parentId || session.directory !== directory))) visited.delete(id)
      const bind = visited.has(id) && session
      const prior = roots.get(id)
      if (prior && (!bind || prior.directory !== directory)) {
        roots.delete(id)
        send({ type: 'close', ...prior })
      }
      if (bind && !roots.has(id)) {
        const root = { id, directory, epoch: ++epoch }
        roots.set(id, root)
        send({ type: 'open', ...root })
      }
    }
  }
  async function inspect(directory, probe, timeout = 2) {
    const response = await Server.RpcAsync('sesswire', 'inspect', { probe },
      { server: 'local', directory, timeout })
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
        const revision = serverEpoch
        const result = await inspect(directory, frame.probe)
        if (revision === serverEpoch) reply.result = result
      } else if (type === 'prompt') {
        const { sessionID, id, text } = frame
        // A service can be replaced while the pipe is in flight. Retry only
        // the read, never the POST. Recheck the tab after every await.
        reply.skipped = true
        if (!/^msg_[a-f0-9]{26}$/.test(id) || typeof text !== 'string') return send(reply)
        let proof
        while (!proof && current(frame)) {
          // The host clamps native request timeouts to at least one second.
          const seconds = Math.floor((frame.expires - Date.now()) / 1000)
          if (seconds < 1) break
          const revision = serverEpoch
          try { proof = await inspect(directory, key, Math.min(2, seconds)) } catch {}
          if (!current(frame)) return send(reply)
          if (revision !== serverEpoch) proof = undefined
          if (!proof) await task.wait(0.1)
        }
        if (!proof || proof.instance !== frame.instance) return send(reply)
        delete reply.skipped
        const response = await Server.RequestAsync('POST', '/api/session/' + sessionID + '/prompt',
          { id, text, delivery: 'queue' }, { server: 'local', directory, timeout: 8 })
        const { status, json } = response
        if (status === 200) reply.result = json?.data
        else {
          const tag = json?._tag
          if ((status === 400 && (tag === 'InvalidRequestError' || tag === 'SkillLoadError')) ||
              (status === 401 && tag === 'UnauthorizedError') || (status === 409 && tag === 'ConflictError') ||
              (status === 404 && (tag === 'SessionNotFoundError' || tag === 'LocationNotFoundError'))) reply.rejected = tag
        }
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
  Servers.Changed.Connect(() => { serverEpoch++; sync() })
  sync()
})
