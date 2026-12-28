// Stable stdio entry for existing Codex configurations and the installer.
import { createInterface } from 'node:readline'
import { isMain } from '../runtime/is-main.js'
import { createCodexMcp } from './codex/mcp.js'

export { createCodexMcp, windowsCommandLineLength } from './codex/mcp.js'

if (isMain(import.meta)) {
  let adapter
  try { adapter = createCodexMcp() } catch { process.exitCode = 1 }
  if (adapter) {
    const input = createInterface({ input: process.stdin })
    const pending = new Set()
    input.on('line', line => {
      let request
      try { request = JSON.parse(line) } catch { return }
      const task = adapter.handle(request).then(response => {
        if (response && !process.stdout.destroyed) process.stdout.write(JSON.stringify(response) + '\n')
      }).catch(() => {}).finally(() => pending.delete(task))
      pending.add(task)
    })
    input.on('close', () => { void adapter.close().then(() => Promise.allSettled([...pending])) })
  }
}
