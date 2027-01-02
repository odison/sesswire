// Product identities only. Registration also covers experimental adapters.
export const KNOWN_PRODUCTS = Object.freeze(['codex', 'claude', 'codebuddy', 'qoder', 'copilot', 'opencode', 'claude-desktop'])
export const PRODUCT_ID_MAX_LENGTH = 64

export const isKnownProduct = value => typeof value === 'string' && KNOWN_PRODUCTS.includes(value)
