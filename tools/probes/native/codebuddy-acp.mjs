import { randomUUID } from 'node:crypto'
import { mkdir, writeFile, access } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// The public IDE bridge is a different protocol surface from the bundled
// Harness ACP v2 server. Never list/load an existing conversation in this probe.
export class AcpPeer {
  constructor(child, { timeoutMs = 10_000, onUpdate = () => {} } = {}) {
    this.child = child
    this.timeoutMs = timeoutMs
    this.onUpdate = onUpdate
    this.nextId = 1
    this.pending = new Map()
    this.buffer = ''
    this.closed = false
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => this.read(chunk))
    child.stdout.on('error', () => this.fail('acp-read-failed'))
    child.stdout.on('close', () => this.fail('acp-read-closed'))
    // Writable errors emit an error event even when write has a callback.
    // Keep these listeners through close so a late EPIPE cannot crash cleanup.
    child.stdin.on('error', () => this.fail('acp-write-failed'))
    child.stdin.on('close', () => this.fail('acp-write-closed'))
    child.on('error', () => this.fail('acp-process-error'))
    child.on('exit', () => this.fail('acp-process-exited'))
  }

  request(method, params, timeoutMs = this.timeoutMs) {
    if (this.closed) return Promise.reject(new Error('acp-closed'))
    const id = this.nextId++
    return new Promise((resolveRequest, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('acp-response-timeout'))
      }, timeoutMs)
      this.pending.set(id, { resolve: resolveRequest, reject, timer })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  write(frame) {
    if (this.closed) return
    try {
      this.child.stdin.write(JSON.stringify(frame) + '\n', error => {
        if (error) this.fail('acp-write-failed')
      })
    } catch { this.fail('acp-write-failed') }
  }

  read(chunk) {
    if (this.closed) return
    this.buffer += chunk
    if (this.buffer.length > 1_048_576) return this.fail('acp-frame-limit')
    let newline
    while ((newline = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newline)
      this.buffer = this.buffer.slice(newline + 1)
      if (!line.trim()) continue
      let frame
      try { frame = JSON.parse(line) } catch { this.fail('acp-invalid-json'); return }
      if (frame?.jsonrpc !== '2.0') { this.fail('acp-invalid-frame'); return }
      if (frame.id !== undefined && frame.method) {
        // No permission or question is approved by this capability probe.
        this.write({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: 'Probe does not handle client requests' } })
      } else if (frame.id !== undefined) {
        const pending = this.pending.get(frame.id)
        if (!pending) continue
        this.pending.delete(frame.id)
        clearTimeout(pending.timer)
        if (frame.error) pending.reject(new Error('acp-native-error'))
        else pending.resolve(frame.result)
      } else if (frame.method === 'session/update') {
        this.onUpdate(frame.params)
      }
    }
  }

  fail(code) {
    this.closed = true
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(code))
    }
    this.pending.clear()
  }

  close() {
    this.fail('acp-closed')
    try { this.child.stdin.end() } catch {}
  }
}

export async function runProbe({ installRoot, prompt = false }) {
  const executable = join(installRoot, 'CodeBuddy CN.exe')
  const cli = join(installRoot, 'resources', 'app', 'out', 'cli.js')
  await Promise.all([access(executable), access(cli)])
  const probeRoot = join(process.env.LOCALAPPDATA || process.cwd(), 'Sesswire', 'native-probe', 'codebuddy-' + randomUUID())
  const workspace = join(probeRoot, 'workspace')
  await mkdir(workspace, { recursive: true })
  await writeFile(join(workspace, 'SESSWIRE-DISPOSABLE-PROBE.txt'), 'Disposable Sesswire CodeBuddy ACP capability probe. No existing conversation is targeted.\n')
  const evidence = { startedAt: new Date().toISOString(), probeRoot, workspace, publicInterface: 'buddycn --acp <exact-workspace>', outcome: 'unproven', sessionId: null, modelCalled: false, markerObserved: false, scopedMcpOrPluginSetup: 'unsupported-by-ide-acp-bridge' }
  // The installed bridge auto-launches an IDE window if its exact-cwd
  // endpoint is not published yet. A successful -n launcher exit does not
  // prove readiness, and fallback launch may reuse a shared user window.
  // Keep native execution disabled until an attach-only or credential-free
  // exact-window readiness contract has been independently established.
  evidence.failure = 'exact-window-readiness-unproven'
  evidence.failurePhase = 'readiness-gate'
  evidence.promptRequested = prompt
  evidence.nativeProcessesStarted = 0
  evidence.finishedAt = new Date().toISOString()
  await writeFile(join(probeRoot, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  return evidence
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] || '')).href) {
  const args = process.argv.slice(2)
  if (args.includes('--help')) {
    process.stdout.write('node codebuddy-acp.mjs <CodeBuddy CN install directory> [--prompt-marker]\nNative execution is currently disabled: exact-window readiness is unproven. Records blocked evidence only; starts no product process and makes no model call, including with --prompt-marker. Does not change provider, authentication, MCP, or plugin configuration.\n')
  } else if (!args[0] || args.some((arg, i) => i > 0 && arg !== '--prompt-marker')) {
    process.stderr.write('Expected installation directory and optional --prompt-marker.\n')
    process.exitCode = 2
  } else {
    try {
      const evidence = await runProbe({ installRoot: resolve(args[0]), prompt: args.includes('--prompt-marker') })
      process.stdout.write(JSON.stringify(evidence, null, 2) + '\n')
      if (evidence.failure) process.exitCode = 1
    } catch { process.stderr.write('Probe could not initialize.\n'); process.exitCode = 1 }
  }
}
