import { tomlModelField } from '@cherrystudio/agent-runtime-acp/profile'
import { readCachedAcpAccount, type AcpAccountReader, type AcpHarnessAdapter } from '@cherrystudio/agent-runtime-acp/v1'

import { KimiSubagentBridge, type KimiSubagentWatcher } from './subagent'

export {
  KimiSubagentBridge,
  isSafeKimiAgentId,
  isSafeKimiSessionId,
  type KimiSubagentWatcher,
  type KimiSubagentWatcherEvent
} from './subagent'

export const readKimiAccount: AcpAccountReader = async (agent, response, { env }) => {
  if (env.KIMI_API_KEY || env.KIMI_CODE_API_KEY) return { status: 'unknown' }
  return readCachedAcpAccount(agent, response, 'login')
}

export const kimiModelProfile = tomlModelField('kimi-config', 'default_model')

export function createKimiAcpAdapter(options?: { watchSubagents?: KimiSubagentWatcher }): AcpHarnessAdapter {
  return {
    bind: ({ sessionId, emitUpdate }) => {
      const subagents = new KimiSubagentBridge(sessionId, emitUpdate, options?.watchSubagents)
      return {
        describeCommand: ({ name }) => (/^skill:\S+$/.test(name) ? { skill: true } : undefined),
        postSettleContinuation: true,
        observeUpdate: (update) => subagents.observeUpdate(update),
        close: () => subagents.close()
      }
    }
  }
}

export const kimiAcpAdapter: AcpHarnessAdapter = createKimiAcpAdapter()
