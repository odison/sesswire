// Shared addressing rules. Product namespace never implies collaboration scope.
export class RoutingError extends Error {
  constructor(status, code, message = code) { super(message); this.name = 'RoutingError'; this.status = status; this.code = code }
}

export const SHORTCODE = /^@[A-HJ-NP-Z2-9]{5}$/i

export function normalizePart(value) {
  if (typeof value !== 'string' || value.length > 256) throw new RoutingError(400, 'invalid-name')
  const normalized = value.normalize('NFKC').replace(/\p{Script=Latin}/gu, char => char.toLowerCase()).normalize('NFKC')
  if ([...normalized].length > 64 || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N}._-]*$/u.test(normalized)) throw new RoutingError(400, 'invalid-name')
  return normalized
}

export function parseTarget(value) {
  if (typeof value !== 'string' || !value.length || value.length > 256) throw new RoutingError(400, 'invalid-target')
  if (SHORTCODE.test(value)) return { kind: 'shortcode', code: value.toUpperCase() }
  // Classify the raw spelling before NFKC: full-width @ never becomes a shortcode.
  const colon = value.indexOf(':')
  if (colon !== -1) {
    const code = value.slice(colon + 1)
    if (!SHORTCODE.test(code)) throw new RoutingError(400, 'invalid-target')
    // A single dot cannot be a peer alias, including on older installations.
    const node = value.slice(0, colon) === '.' ? '.' : normalizePart(value.slice(0, colon))
    if (/^\d+(?:\.\d+){3}$/.test(node)) throw new RoutingError(400, 'invalid-target')
    return { kind: 'qualified-shortcode', node, code: code.toUpperCase() }
  }
  const parts = value.split('/')
  if (parts.length === 1) return { kind: 'name', scope: null, name: normalizePart(parts[0]) }
  if (parts.length === 2) return { kind: 'name', scope: normalizePart(parts[0]), name: normalizePart(parts[1]) }
  throw new RoutingError(400, 'invalid-target')
}

export function canonicalTarget(parsed) {
  if (parsed.kind === 'shortcode') return parsed.code
  if (parsed.kind === 'qualified-shortcode') return parsed.node + ':' + parsed.code
  return (parsed.scope ? parsed.scope + '/' : '') + parsed.name
}
