// Loaded only in a disposable OpenCode Desktop Drive profile by smoke.py.
module.exports = require('@opencode/plugin').defineWindow(({ services }) => {
  const { App, Server, Sessions, Tabs, Workspace } = services
  const id = DRIVER_ID
  task.spawn(async () => {
    while (!Server.IsLive() || !Server.IsLocal()) await task.wait(0.1)
    await Workspace.WriteFileAsync(id + '.ready', App.Version)
    let last
    for (;;) {
      await task.wait(0.1)
      const { text } = await Workspace.ReadFileAsync(id + '.json')
      if (!text || text === last) continue
      last = text
      const { key, action, target } = JSON.parse(text)
      if (action === 'open') Tabs.Open({ sessionId: target, server: 'local' })
      if (action === 'close') Tabs.Close(Tabs.List().find(tab => tab.sessionId === target).id)
      // The host publishes the routed session and tab list asynchronously.
      while (action === 'open' && Sessions.Routed()?.id !== target) await task.wait(0.05)
      while (action === 'close' && Tabs.List().some(tab => tab.sessionId === target)) await task.wait(0.05)
      const sessions = Tabs.List().map(tab => tab.sessionId).filter(Boolean)
      await Workspace.WriteFileAsync(key + '.json', JSON.stringify({ active: Sessions.Routed()?.id, sessions }))
    }
  })
})
