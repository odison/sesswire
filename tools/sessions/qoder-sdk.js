import { parseArgs } from 'node:util'
import { createQoderSdkSession } from '../../src/adapters/qoder/sdk.js'
import { readAutoJoin } from '../../src/adapters/shared/session-client.js'

const printAssistantText = message => {
  if (message?.type === 'assistant') {
    for (const block of message.message?.content ?? []) {
      if (block?.type === 'text' && typeof block.text === 'string') process.stdout.write(block.text)
    }
  }
  if (message?.type === 'result' && message.is_error) {
    const detail = message.error_message || message.errors?.[0] || 'Qoder SDK session failed'
    process.stderr.write(`\n[Qoder error] ${detail}\n`)
  }
}

const joinHint = 'Pass --join to the launcher or run npm run qoder:session -- --join to join a new SDK session. This command cannot resume a previous session.'
let session
let stopping = false
const stop = async signal => {
  if (stopping) return
  stopping = true
  process.stderr.write(`\n[Qoder Sesswire] stopping (${signal})\n`)
  await session?.close()
}

process.once('SIGINT', () => { void stop('SIGINT') })
process.once('SIGTERM', () => { void stop('SIGTERM') })

try {
  const { values } = parseArgs({ options: { join: { type: 'boolean' } } })
  const explicit = values.join === true
  // This standalone command predates the installer. Preserve its behavior
  // only when there is no installation record at all.
  if (!explicit && !readAutoJoin(process.env, 'qoder', { whenMissing: true })) {
    throw new Error('Automatic joining is disabled for Qoder. ' + joinHint)
  }
  const allowedTools = process.env.SESSWIRE_QODER_ALLOWED_TOOLS?.split(',').map(name => name.trim())
  let warning
  const sdk = createQoderSdkSession({ autoJoin: !explicit, explicitJoin: explicit, allowedTools, onMessage: printAssistantText,
    onWarning: message => { warning = message } })
  if (warning) throw new Error(warning)
  session = sdk
  session.submit('Sesswire session startup. Respond with READY and wait for messages. Do not use tools.')
  const timer = setTimeout(() => { void stop('SDK initialization timed out after 60 seconds') }, 60000)
  const completion = session.run()
  void completion.catch(() => {})
  const identity = await session.ready.finally(() => clearTimeout(timer))
  if (!identity.online) process.stderr.write('[Qoder Sesswire] waiting for a router binding, retrying in the background\n')
  const bound = await session.firstBinding
  if (warning) throw new Error(warning + '. ' + joinHint)
  if (bound && !stopping) {
    if (bound.left) throw new Error('This session left Sesswire. ' + joinHint)
    if (!bound.joined) throw new Error('Session did not join Sesswire.')
    process.stderr.write(`[Qoder Sesswire] joined as ${bound.shortcode}, SDK session ${identity.nativeId}\n`)
  }
  await completion
} catch (error) {
  process.stderr.write(`[Qoder Sesswire] ${error?.message || 'session failed'}\n`)
  process.exitCode = 1
} finally {
  await session?.close()
}
