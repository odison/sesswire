import { joinSession } from '@github/copilot-sdk/extension'
import { attachCopilot } from '../../adapter.js'

// The CLI owns this session and uses stdio for the extension protocol.
const adapter = await attachCopilot({ joinSession })
// The SDK can terminate the extension from its own end listener on /resume.
process.stdin.prependOnceListener('end', adapter.close)
