export const MAX_MESSAGE_BYTES = 16_384

// SQLite text reads can truncate at NUL; UTF-8 encoding replaces lone surrogates.
function wellFormedText(value) {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0')
}

export function validText(value, limit = MAX_MESSAGE_BYTES) {
  return wellFormedText(value) && Buffer.byteLength(value, 'utf8') <= limit
}

export function messageBodyError(value) {
  if (!wellFormedText(value)) return 'invalid-message'
  return Buffer.byteLength(value, 'utf8') > MAX_MESSAGE_BYTES ? 'message-too-large' : null
}
