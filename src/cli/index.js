import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { SHORTCODE } from '../core/addressing.js'
import { localPaths, UUID } from '../runtime/config.js'
import { isMain } from '../runtime/is-main.js'
import { CliError, adminRequest, localEndpoint, safeJson, terminalText } from './common.js'
import { runNetwork } from './network.js'

const usage = `Usage: sesswire status [--json]
       sesswire sessions [--limit 1..500] [--json]
       sesswire messages [--limit 1..100] [--json]
       sesswire message <UUID> [--json]
       sesswire console
       sesswire console password reset
       sesswire network [--help | <action> ...]
       sesswire scope show <scope>
       sesswire scope set <scope> <expectedVersion> <memberShortcodesCsv> [defaultShortcodesCsv]
       sesswire name set <scope> <name> <expectedVersion> <unicast|group> <targetShortcodesCsv>
       sesswire name delete <scope> <name> <expectedVersion>
       sesswire nickname transfer <nickname> <holderShortcode> <recipientShortcode>
`
const execute = promisify(execFile)
const stateLabels = { pending: 'waiting for delivery', accepted: 'native input accepted', failed: 'delivery failed', unknown: 'outcome unknown' }
const acceptedMeaning = 'Accepted does not mean the model has read the message or completed the task. Explicit replies are separate messages.'

function parseArgs(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) return { help: true }
  const [command, ...options] = args
  if (!['status', 'sessions', 'messages', 'message', 'console'].includes(command)) throw new CliError(usage, 2)
  let json = false
  let limit
  let messageId = null
  for (let i = 0; i < options.length; i++) {
    const option = options[i]
    if (option === '--json' && !json && command !== 'console') json = true
    else if (option === '--limit' && limit === undefined && ['sessions', 'messages'].includes(command)) {
      const value = options[++i]
      const maximum = command === 'sessions' ? 500 : 100
      if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value) || Number(value) > maximum) throw new CliError(usage, 2)
      limit = Number(value)
    } else if (command === 'message' && messageId === null && typeof option === 'string' && UUID.test(option)) messageId = option
    else throw new CliError(usage, 2)
  }
  if (command === 'message' && messageId === null) throw new CliError(usage, 2)
  return { command, json, request: { sessionLimit: command === 'sessions' ? limit ?? 100 : 100, messageLimit: command === 'messages' ? limit ?? 50 : 50, messageId } }
}

async function readObserverToken(env) {
  let token
  try { token = (await readFile(localPaths(env).observerTokenPath, 'utf8')).trim() }
  catch (error) {
    if (error.code === 'ENOENT') throw new CliError('Local console.token was not found. Start Sesswire locally before using the CLI.')
    throw new CliError('Unable to read the local console.token. Check access to the Sesswire local data directory.')
  }
  if (!/^[0-9a-f]{64}$/i.test(token)) throw new CliError('Local console.token is invalid. A 64-character hexadecimal observation credential is required.')
  return token
}

async function runAdminCommand(args, env, stdout) {
  let path, body
  const [kind, action, ...values] = args
  const version = value => {
    if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new CliError(usage, 2)
    return Number(value)
  }
  const csv = value => {
    if (typeof value !== 'string' || !value.length) throw new CliError(usage, 2)
    const items = value.split(',')
    if (items.some(item => !item || item !== item.trim())) throw new CliError(usage, 2)
    return items
  }
  if (kind === 'scope' && action === 'show' && values.length === 1) { path = '/v1/admin/scope/show'; body = { scope: values[0] } }
  else if (kind === 'scope' && action === 'set' && (values.length === 3 || values.length === 4)) {
    path = '/v1/admin/scope/set'; body = { scope: values[0], expectedVersion: version(values[1]), members: csv(values[2]), defaults: values[3] === undefined ? [] : csv(values[3]) }
  } else if (kind === 'name' && action === 'set' && values.length === 5) {
    path = '/v1/admin/name/set'; body = { scope: values[0], name: values[1], expectedVersion: version(values[2]), mode: values[3], targets: csv(values[4]) }
  } else if (kind === 'name' && action === 'delete' && values.length === 3) {
    path = '/v1/admin/name/delete'; body = { scope: values[0], name: values[1], expectedVersion: version(values[2]) }
  } else if (kind === 'nickname' && action === 'transfer' && values.length === 3) {
    const [nickname, holder, recipient] = values
    if (!nickname || !SHORTCODE.test(holder) || !SHORTCODE.test(recipient)) throw new CliError(usage, 2)
    path = '/v1/admin/nickname/transfer'; body = { nickname, holder, recipient }
  } else throw new CliError(usage, 2)
  const result = await adminRequest(env, path, body)
  stdout.write(safeJson(result) + '\n')
}

function validSnapshot(view) {
  return view !== null && typeof view === 'object' && typeof view.node?.id === 'string' && UUID.test(view.node.id) &&
    typeof view.capturedAt === 'string' && view.counts !== null && typeof view.counts === 'object' &&
    ['sessions', 'joined', 'online', 'messages'].every(key => Number.isSafeInteger(view.counts[key]) && view.counts[key] >= 0) &&
    ['pending', 'accepted', 'failed', 'unknown'].every(key => Number.isSafeInteger(view.counts.deliveries?.[key]) && view.counts.deliveries[key] >= 0) &&
    Array.isArray(view.sessions) && Array.isArray(view.messages) && typeof view.hasMore?.sessions === 'boolean' && typeof view.hasMore?.messages === 'boolean' &&
    (view.selectedMessage === null || (typeof view.selectedMessage === 'object' && Array.isArray(view.selectedMessage?.attempts)))
}

async function observe(endpoint, token, request) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 5000)
  try {
    const response = await fetch(endpoint + '/v1/observe', {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(request)
    })
    if (response.status === 401) throw new CliError('Local Sesswire service rejected console.token. Check that the CLI and service use the same local data directory.')
    if (!response.ok) throw new CliError(`Local Sesswire observation failed (HTTP ${response.status}).`)
    let view
    try { view = await response.json() }
    catch {
      if (controller.signal.aborted) throw new CliError('Local Sesswire observation timed out after 5 seconds.')
      throw new CliError('Local Sesswire returned an invalid observation response.')
    }
    if (!validSnapshot(view)) throw new CliError('Local Sesswire returned an invalid observation response.')
    return view
  } catch (error) {
    if (error instanceof CliError) throw error
    if (controller.signal.aborted) throw new CliError('Local Sesswire observation timed out after 5 seconds.')
    throw new CliError('Cannot reach the local Sesswire service. Start Sesswire and check SESSWIRE_PORT or SESSWIRE_URL.')
  } finally { clearTimeout(timeout) }
}

const deliveryText = state => `${terminalText(state)} (${stateLabels[state] ?? 'unrecognized delivery state'})`

function messageLines(message, details = false) {
  const lines = [
    `${terminalText(message.id)}  ${terminalText(message.createdAt)}`,
    `  From ${terminalText(message.senderShortcode)} (${terminalText(message.senderAddress)}) to ${terminalText(message.target)}`,
    `  Reply to: ${terminalText(message.replyTo ?? 'none')}`,
    `  Body: ${terminalText(message.body)}`
  ]
  for (const delivery of message.deliveries) {
    lines.push(`  Delivery to ${terminalText(delivery.recipientShortcode)} (${terminalText(delivery.recipientAddress)}): ${deliveryText(delivery.state)}; attempts: ${terminalText(delivery.attemptCount)}`)
    if (delivery.detail !== null) lines.push(`    Evidence: ${terminalText(delivery.detail)}`)
  }
  if (details) {
    if (message.resolution?.kind != null) lines.push(`  Resolution: ${terminalText(message.resolution.kind)}`)
    lines.push(`  Attempts: ${message.attempts.length}${message.attemptsTruncated ? ' (truncated to latest 100)' : ''}`)
    for (const attempt of message.attempts) {
      lines.push(`    ${terminalText(attempt.id)} to ${terminalText(attempt.recipientAddress)}: ${deliveryText(attempt.state)}`)
      lines.push(`      Started: ${terminalText(attempt.startedAt)}; finished: ${terminalText(attempt.finishedAt ?? 'not recorded')}`)
      lines.push(`      Evidence: ${terminalText(attempt.evidence)}`)
    }
  }
  return lines
}

function humanOutput(command, view) {
  const lines = [`Sesswire node ${terminalText(view.node.id)}`, `Captured: ${terminalText(view.capturedAt)}`]
  if (command === 'status') {
    lines.push(`${view.counts.sessions} sessions; ${view.counts.joined} joined; ${view.counts.online} online`, `${view.counts.messages} messages`)
    lines.push('Deliveries: ' + Object.entries(stateLabels).map(([state, label]) => `${state}: ${view.counts.deliveries[state]} (${label})`).join('; '))
  } else if (command === 'sessions') {
    lines.push(`Sessions: ${view.sessions.length} of ${view.counts.sessions}${view.hasMore.sessions ? ' (truncated; use --limit up to 500)' : ''}`)
    for (const session of view.sessions) {
      lines.push(`${terminalText(session.shortcode)}  ${terminalText(session.product)}  ${session.joined ? 'joined' : 'not joined'}  ${session.online ? 'online' : 'offline'}  ${terminalText(session.displayName)}`)
      if (session.nickname != null) lines.push(`  Nickname: ${terminalText(session.nickname)}`)
      lines.push(`  Address: ${terminalText(session.address)}; project: ${terminalText(session.projectPath)}; last seen: ${terminalText(session.lastSeenAt)}`)
    }
    lines.push('Online means the adapter heartbeat lease is valid; it does not indicate whether an agent is busy.')
  } else if (command === 'messages') {
    lines.push(`Messages: ${view.messages.length} of ${view.counts.messages}${view.hasMore.messages ? ' (truncated; use --limit up to 100)' : ''}`)
    for (const message of view.messages) lines.push(...messageLines(message))
  } else lines.push(...messageLines(view.selectedMessage, true))
  if (command !== 'sessions') lines.push(acceptedMeaning, 'Unknown is not an automatic retry: prepared handoffs can recover after cancellation; a started native submission is never replayed automatically.')
  return lines.join('\n') + '\n'
}

async function launchBrowser(url) {
  if (process.platform === 'win32') {
    const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    // The fixed script reads its URL from a child-only environment variable. No
    // URL or credential is interpolated into PowerShell or passed through cmd.exe.
    await execute(powershell, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', 'Start-Process -FilePath $env:SESSWIRE_BROWSER_URL'], { env: { ...process.env, SESSWIRE_BROWSER_URL: url }, windowsHide: true, timeout: 5000 })
  } else await execute(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { timeout: 5000 })
}

export async function runCli(args, { env = process.env, stdout = process.stdout, stderr = process.stderr, openBrowser = launchBrowser } = {}) {
  try {
    if (args[0] === 'network') { await runNetwork(args.slice(1), { env, stdout, openBrowser }); return 0 }
    if (['scope', 'name', 'nickname'].includes(args[0])) { await runAdminCommand(args, env, stdout); return 0 }
    if (args[0] === 'console' && args[1] === 'password') {
      if (args.length !== 3 || args[2] !== 'reset') throw new CliError(usage, 2)
      const result = await adminRequest(env, '/v1/admin/console/password/reset', {})
      if (result?.reset !== true || result.defaultPasswordInUse !== true) throw new CliError('Sesswire returned an invalid password reset response.')
      stdout.write('Local console password reset.\n')
      return 0
    }
    const options = parseArgs(args)
    if (options.help) { stdout.write(usage); return 0 }
    const endpoint = localEndpoint(env)
    const token = await readObserverToken(env)
    const view = await observe(endpoint, token, options.request)
    if (options.command === 'message' && view.selectedMessage === null) throw new CliError('Message was not found on this Sesswire node.')
    if (options.command === 'console') {
      const consoleUrl = endpoint + '/console/'
      try { await openBrowser(consoleUrl) }
      catch {
        stdout.write(consoleUrl + '\n')
        stderr.write('Could not open a browser. Open the local URL above; the local console will authenticate automatically.\n')
        return 1
      }
      stdout.write('Opened Sesswire console.\n')
      return 0
    }
    stdout.write(options.json ? safeJson(view) + '\n' : humanOutput(options.command, view))
    return 0
  } catch (error) {
    stderr.write(error instanceof CliError ? error.message.trimEnd() + '\n' : 'Sesswire CLI could not complete the local request.\n')
    return error instanceof CliError ? error.exitCode : 1
  }
}

if (isMain(import.meta)) {
  process.exitCode = await runCli(process.argv.slice(2))
}
