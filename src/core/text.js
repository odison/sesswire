// SQLite text reads can truncate at NUL; UTF-8 encoding replaces lone surrogates.
export function validText(value, limit = 16_384) {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0') && Buffer.byteLength(value, 'utf8') <= limit
}
