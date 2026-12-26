// Claude can import only files inside the plugin. The Node adapters import
// this same reader and supply the text via their own filesystem API.
export const validNamespace = value => typeof value === 'string' && value.length <= 128 && value.trim().length > 0 && !/[\0\uD800-\uDFFF]/u.test(value)

// Only an absent file (undefined) provides defaults. A read failure or an
// invalid required field must never redirect a token to a different router.
export function readRouterSettings(url, namespace, contents, isRouterPort) {
  if (url != null && namespace != null) return { baseUrl: url, namespace }
  let settings = { port: 43129, namespace: 'local' }
  if (contents !== undefined) {
    try { settings = JSON.parse(contents) } catch { return null }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings) ||
        Object.keys(settings).some(key => key !== 'port' && key !== 'namespace')) return null
    if (url == null && !isRouterPort(settings.port)) return null
    if (namespace == null && !validNamespace(settings.namespace)) return null
  }
  return { baseUrl: url ?? 'http://127.0.0.1:' + settings.port, namespace: namespace ?? settings.namespace }
}
