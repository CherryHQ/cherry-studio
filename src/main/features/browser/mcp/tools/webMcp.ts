import { webMcpListSchema, webMcpCallSchema } from '@main/ai/mcp/browserToolDefinitions'

import { getWebContentsSecurityState } from '../../native/nativeSecurityAdapter'
import { BrowserSessionError } from '../../session/BrowserSessionError'
import type { BrowserController } from '../browserController'
import { browserResult } from './result'

export async function handleListWebTools(controller: BrowserController, args: unknown, signal?: AbortSignal) {
  const input = webMcpListSchema.parse(args ?? {})
  return browserResult(controller, input, signal, (session, options) => session.webTools.list(options))
}

export async function handleCallWebTool(controller: BrowserController, args: unknown, signal?: AbortSignal) {
  const input = webMcpCallSchema.parse(args)
  return browserResult(controller, input, signal, (session, options) => {
    if (getWebContentsSecurityState(session.guest).level === 'dangerous') {
      throw new BrowserSessionError('unsafe_page')
    }
    return session.webTools.call(input.toolId, input.args, options)
  })
}
