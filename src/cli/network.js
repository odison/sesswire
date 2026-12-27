import { isIPv4 } from 'node:net'
import { UUID } from '../core/identity.js'
import { CliError, adminRequest, localEndpoint, safeJson, terminalText } from './common.js'

const deliveryHint = `Use your agent's sesswire_send tool (Claude Code: mcp__sesswire__send) to message a session shared by a trusted peer.
Set the target to alias:@shortcode (e.g. lab:@ABCDE). Multi-hop relay is not supported.`

const usage = `Usage: npm run network -- <action> [--json]
  help                           Show this usage summary
  status                         Show LAN settings, pairing requests and trusted peers
  open                           Open local network management in the browser
  enable <localIPv4> [port]      Listen on one local address (default port: 43130)
  disable                        Stop listening without forgetting trusted peers
  invite                         Accept pairing requests for two minutes
  pair <peerIPv4> [port]         Request pairing while the peer is inviting
  confirm <requestId> <alias>    Approve on this machine after comparing both fingerprints
  reject <requestId>             Decline a pairing request
  probe <nodeId> [<IPv4> [port]] Verify a peer; save a new address only after verification
  revoke <nodeId>                Revoke local trust in a peer
  share <shortcode> [name]        Publish one joined local session to trusted peers
  unshare <shortcode>             Stop publishing one local session
  sync                           Refresh the shared session directory now

Use a private IPv4 address or 127.0.0.1, and a port from 1024 to 65535.
Pairings are saved even when you disable LAN.
If LAN stays enabled, the router tries to listen on the saved address at its next start.
If a peer's address or port changes, use probe to verify and save the new settings.

In Windows PowerShell, quote shortcodes as in npm.cmd run network -- share '@ABCDE'
For machine-readable output, run npm.cmd --silent run network -- status --json

Use the network page to manage peers and sharing.
${deliveryHint}
`

function parse(args) {
  const json = args.at(-1) === '--json'
  const [action = 'status', ...values] = json ? args.slice(0, -1) : args
  const invalid = () => { throw new CliError(usage, 2) }
  if (values.some(value => !value || value.startsWith('-'))) invalid()
  const endpoint = (host, port = '43130') => {
    if (!isIPv4(host) || !/^[1-9]\d{0,4}$/.test(port) || Number(port) < 1024 || Number(port) > 65535) invalid()
    return { host, port: Number(port) }
  }
  const [id, alias] = values
  let body
  if (['status', 'open', 'disable', 'invite'].includes(action) && !values.length) body = {}
  else if (['enable', 'pair'].includes(action) && [1, 2].includes(values.length)) body = endpoint(...values)
  else if (action === 'confirm' && values.length === 2 && UUID.test(id)) body = { requestId: id, alias }
  else if (action === 'reject' && values.length === 1 && UUID.test(id)) body = { requestId: id }
  else if (action === 'revoke' && values.length === 1 && UUID.test(id)) body = { nodeId: id }
  else if (action === 'probe' && values.length <= 3 && UUID.test(id)) {
    body = { nodeId: id, ...(values.length > 1 ? endpoint(values[1], values[2]) : {}) }
  } else if (action === 'share' && (values.length === 1 || values.length === 2) && /^@[A-HJ-NP-Z2-9]{5}$/i.test(id)) {
    body = { shortcode: id.toUpperCase(), shared: true, name: alias ?? null }
  } else if (action === 'unshare' && values.length === 1 && /^@[A-HJ-NP-Z2-9]{5}$/i.test(id)) {
    body = { shortcode: id.toUpperCase(), shared: false, name: null }
  } else if (action === 'sync' && !values.length) {
    body = {}
  } else invalid()
  return { action, body, json }
}

function describe(view) {
  const text = terminalText
  const state = !view.enabled ? 'disabled' : view.listening ? 'listening' : 'not listening'
  const lines = [
    `Local node: ${text(view.nodeId)}`,
    `Local fingerprint: ${text(view.fingerprint ?? 'not generated')}`,
    `LAN: ${state}${view.host ? ` at ${text(view.host)}:${text(view.port)}` : ''}`
  ]
  if (view.error) lines.push(`  Error: ${text(view.error)}`)
  for (const item of view.interfaces) lines.push(`  ${text(item.name)}: ${text(item.host)}`)
  if (view.inviteUntil) lines.push(`Accepting pairing requests until ${text(view.inviteUntil)}`)
  lines.push(`Pending requests: ${view.pending.length}`)
  for (const request of view.pending) {
    lines.push(`  ${text(request.direction)} ${text(request.requestId)} at ${text(request.host)}:${text(request.port)}`,
      `    Peer node: ${text(request.nodeId)}`,
      `    Peer fingerprint: ${text(request.fingerprint)}`,
      `    ${request.confirmed ? `Approved locally as ${text(request.alias)}; waiting for peer` : 'Awaiting local approval'}; expires ${text(request.expiresAt)}`)
  }
  if (view.pending.length) lines.push('Compare both full node IDs and fingerprints with the other machine before confirming on each side.')
  lines.push(`Trusted peers: ${view.peers.length}`)
  for (const peer of view.peers) {
    if (peer.syncError) lines.push(`  Directory sync: ${text(peer.syncError)}`)
    lines.push(`  ${text(peer.alias)} at ${text(peer.host)}:${text(peer.port)}  ${text(peer.nodeId)}`,
      `    Peer fingerprint: ${text(peer.fingerprint)}`,
      `    Paired: ${text(peer.pairedAt)}; last verified: ${text(peer.lastSeenAt ?? 'unknown')}`)
  }
  if (Array.isArray(view.localSessions)) {
    lines.push(`Published local sessions: ${view.localSessions.filter(item => item.shared).length}/${view.localSessions.length}`)
    for (const item of view.localSessions) {
      lines.push(`  ${text(item.target ?? item.shortcode)}  ${text(item.product)}  ${item.shared ? `published${item.name ? ` as ${text(item.name)}` : ''}` : 'local only'}${item.online ? '' : '  offline'}`)
    }
  }
  if (Array.isArray(view.remoteSessions)) {
    lines.push(`Shared directory: ${view.remoteSessions.length} remote sessions`)
    for (const item of view.remoteSessions) {
      const target = item.qualifiedTarget ?? item.target ?? item.shortcode
      lines.push(`  ${text(target)}  ${text(item.node)}${item.nameConflict ? '  [name conflict]' : ''}  ${text(item.product)}${item.name ? `  ${text(item.name)}` : ''}  ${item.reachable ? 'reachable' : 'unreachable'}${item.online ? ', online' : ', offline'}`)
    }
  }
  lines.push('Trust does not imply current reachability.', deliveryHint)
  return lines.join('\n')
}

export async function runNetwork(args, { env, stdout, openBrowser }) {
  if (args.length === 1 && ['help', '-h', '--help'].includes(args[0])) return stdout.write(usage)
  const { action, body, json } = parse(args)
  if (action === 'open') {
    const result = await adminRequest(env, '/v1/admin/network/ticket', {})
    if (typeof result?.ticket !== 'string' || !UUID.test(result.ticket)) throw new CliError('Sesswire returned an invalid network ticket.')
    // Fragments stay out of HTTP requests. Never echo the URL or the opener's error.
    try { await openBrowser(`${localEndpoint(env)}/console/network#ticket=${result.ticket}`) }
    catch { throw new CliError('Could not open a browser. Check your default browser and run the network open command again.') }
    return stdout.write(json ? safeJson({ opened: true }) + '\n' : 'Opened Sesswire network management.\n')
  }
  const view = await adminRequest(env, `/v1/admin/network/${action === 'unshare' ? 'share' : action}`, body, 60_000)
  if (!UUID.test(view?.nodeId) || !Array.isArray(view.interfaces) || !Array.isArray(view.pending) || !Array.isArray(view.peers)) {
    throw new CliError('Sesswire returned an invalid network status.')
  }
  stdout.write((json ? safeJson(view) : describe(view)) + '\n')
}
