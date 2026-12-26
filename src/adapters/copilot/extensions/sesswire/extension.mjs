import { joinSession } from '@github/copilot-sdk/extension'
import { attachCopilot } from '../../adapter.js'

// The CLI owns this session and uses stdio for the extension protocol.
const adapter = await attachCopilot({ joinSession })
process.stdin.once('end', adapter.close)
