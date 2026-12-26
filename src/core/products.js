// Product identities only. CodeBuddy is a candidate; its native adapter is unverified.
export const KNOWN_PRODUCTS = Object.freeze(['codex', 'claude', 'codebuddy', 'qoder', 'copilot', 'opencode'])
export const PRODUCT_ID_MAX_LENGTH = 64

export const isKnownProduct = value => typeof value === 'string' && KNOWN_PRODUCTS.includes(value)
