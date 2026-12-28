import { createSessionClient, sessionTools } from '../shared/session-client.js'
import { publishCopilotStatus } from './status.js'

export async function attachCopilot({ joinSession, ...options }) {
  let session
  let nativeId
  const client = createSessionClient({
    ...options, product: 'copilot', displayName: 'GitHub Copilot CLI', projectPath: process.cwd(), watchDisconnect: true,
    async enqueue(id, prompt) {
      if (id !== nativeId || session.sessionId !== id) {
        return { outcome: 'failed', evidence: 'copilot-session-changed' }
      }
      // Join a running turn at its next step. Queued input waits for the whole task.
      const messageId = await session.send({ prompt, mode: 'immediate' })
      return typeof messageId === 'string' && messageId.trim()
        ? { outcome: 'accepted', evidence: 'copilot-send-acknowledged' }
        : { outcome: 'unknown', evidence: 'copilot-missing-message-id' }
    }
  })
  const tools = sessionTools.map(({ name, description, inputSchema }) => ({
    name, description, parameters: inputSchema, defer: 'never',
    async handler(args, invocation) {
      try {
        if (!nativeId || session.sessionId !== nativeId || invocation?.sessionId !== nativeId) {
          throw new Error('Copilot session identity mismatch')
        }
        return JSON.stringify(await client.callTool(nativeId, name, args))
      } catch (error) {
        return { resultType: 'failure', textResultForLlm: error.message || 'Sesswire request failed' }
      }
    }
  }))

  session = await joinSession({ tools })
  nativeId = session?.sessionId
  if (typeof nativeId !== 'string' || !nativeId.trim() || nativeId.length > 256) {
    throw new Error('Copilot CLI did not supply a session ID')
  }
  void client.start(nativeId)
  const stopStatus = publishCopilotStatus(nativeId, options.env, () => {
    if (session.sessionId !== nativeId) return null
    return client.snapshot?.(nativeId) ?? { disconnected: true }
  })
  return { async close() { await Promise.all([stopStatus(), client.close()]) } }
}
