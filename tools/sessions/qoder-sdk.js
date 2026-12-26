import { createQoderSdkSession } from '../../src/adapters/qoder-sdk.js'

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
  const allowedTools = process.env.SESSWIRE_QODER_ALLOWED_TOOLS?.split(',').map(name => name.trim())
  session = createQoderSdkSession({ allowedTools, onMessage: printAssistantText })
  session.submit('Sesswire session startup. Respond with READY and wait for messages. Do not use tools.')
  const timer = setTimeout(() => { void stop('SDK initialization timed out after 60 seconds') }, 60000)
  const completion = session.run()
  void completion.catch(() => {})
  const identity = await session.ready.finally(() => clearTimeout(timer))
  const membership = !identity.online ? 'waiting for a router binding, retrying in the background'
    : identity.joined ? 'joined as ' + identity.shortcode
      : (identity.left ? 'left Sesswire' : 'not joined') + ' (' + identity.shortcode + ')'
  process.stderr.write(`[Qoder Sesswire] ${membership}, SDK session ${identity.nativeId}\n`)
  await completion
} catch (error) {
  process.stderr.write(`[Qoder Sesswire] ${error?.message || 'session failed'}\n`)
  process.exitCode = 1
} finally {
  await session?.close()
}
