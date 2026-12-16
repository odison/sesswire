export function register(on) {
  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'identity',
      description: 'Return current native session ID for a disposable interface test',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      isDeferred: false,
      isReadOnly: true
    })
    return next(e)
  })
  on('tool.call', { tool: 'mcp__sesswire-probe__identity' }, async ($, e, next) => ({
    result: JSON.stringify({ sessionId: await $.session.id() })
  }))
}
