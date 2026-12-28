import { createHash } from 'node:crypto'

// OpenCode deduplicates across sessions. A multicast needs one ID per recipient.
export function nativeMessageId(messageId, nativeId) {
  const key = JSON.stringify([messageId, nativeId])
  return 'msg_' + createHash('sha256').update(key).digest('hex').slice(0, 26)
}

// OpenCode 2.5.1 declares these tagged errors for session.prompt. A transport
// error or an unrecognized response does not establish that the prompt failed.
const rejections = new Set([
  'InvalidRequestError', 'UnauthorizedError', 'SessionNotFoundError',
  'LocationNotFoundError', 'ConflictError', 'SkillLoadError'
])

export async function deliver({ client, nativeId, text, signal, messageId, current }) {
  let submitted = false
  try {
    if (typeof messageId !== 'string' || !messageId || typeof nativeId !== 'string' || !nativeId ||
        typeof text !== 'string' || typeof client?.session?.prompt !== 'function') {
      return { outcome: 'failed', evidence: 'opencode-queue-not-started' }
    }
    const id = nativeMessageId(messageId, nativeId)
    if (current() !== true || signal.aborted) return { outcome: 'failed', evidence: 'opencode-queue-not-started' }
    submitted = true
    const receipt = await client.session.prompt({ sessionID: nativeId, id, text, delivery: 'queue' }, { signal })
    // A repeated ID can return an old receipt even if the supplied text differs.
    if (receipt?.id !== id || receipt.sessionID !== nativeId || receipt.type !== 'user' ||
        receipt.delivery !== 'queue' || receipt.payload?.text !== text) {
      return { outcome: 'unknown', evidence: 'opencode-queue-invalid-receipt' }
    }
    return { outcome: 'accepted', evidence: 'opencode-queue-acknowledged' }
  } catch (error) {
    if (!submitted || error === notSubmitted) return { outcome: 'failed', evidence: 'opencode-queue-not-started' }
    if (rejections.has(error?._tag)) return { outcome: 'failed', evidence: 'opencode-queue-rejected' }
    return { outcome: 'unknown', evidence: 'opencode-queue-result-unknown' }
  }
}

// Only the local Desktop bridge can establish that it never called RequestAsync.
export const notSubmitted = Symbol('opencode-not-submitted')
