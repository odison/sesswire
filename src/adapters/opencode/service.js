import { randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { localPaths, UUID } from '../../runtime/config.js'
import { sessionTools } from '../session-client.js'
import { listenForWindows } from './channel.js'
import { publishEndpoint } from './discovery.js'

const schema = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false })
const string = { type: 'string' }
const rpc = { id: 'sesswire', methods: { inspect: {
  input: schema({ probe: string }), output: schema({ probe: string, instance: string })
} }, events: {} }

export const directory = env => join(localPaths(env).root, 'opencode')

export async function inspectService(client) {
  const probe = randomUUID()
  const result = await client.rpc(rpc).inspect({ probe }, { signal: AbortSignal.timeout(2500) })
  if (result?.probe !== probe || !UUID.test(result.instance)) throw new Error('opencode-instance-unavailable')
  return result.instance
}

export async function attachServer(context, env = process.env) {
  const instance = randomUUID()
  const secret = randomBytes(32).toString('hex')
  let server, remove
  async function close() {
    await server?.close()
    await remove?.().catch(() => {})
  }
  try {
    server = await listenForWindows({ instance, secret })
    remove = await publishEndpoint(directory(env), { instance, secret, port: server.port })
    await context.rpc.register(rpc, { inspect: async ({ probe }) => ({ probe, instance }) })
  } catch {
    await close()
    server = undefined
  }
  try {
    await context.tool.transform(editor => {
      for (const { name, description, inputSchema } of sessionTools) {
        editor.add({ name, description, input: inputSchema, options: { codemode: false },
          async execute(args, ctx) {
            if (!server) throw new Error('opencode-channel-unavailable')
            const value = await server.invoke(ctx.sessionID, name, args)
            return { content: JSON.stringify(value) }
          }
        })
      }
    })
  } catch {
    await close()
    throw new Error('opencode-tool-registration-failed')
  }
  return close
}
