import { tomlModelField } from '@cherrystudio/agent-runtime-acp/profile'
import { readCachedAcpAccount, type AcpAccountReader, type AcpHarnessAdapter } from '@cherrystudio/agent-runtime-acp/v1'

import { kimiPermissions } from './permissions'
import { KimiSubagentBridge, type KimiSubagentWatcher } from './subagent'
import { projectKimiToolCall } from './tools'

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

const kimiControlCommands = new Set(['clear', 'help', 'mcp', 'new', 'plan', 'status', 'tasks', 'usage'])

export function createKimiAcpAdapter(options?: { watchSubagents?: KimiSubagentWatcher }): AcpHarnessAdapter {
  return {
    projectToolCall: projectKimiToolCall,
    permissionQuestion: kimiPermissions.permissionQuestion,
    bind: ({ sessionId, emitUpdate }) => {
      const subagents = new KimiSubagentBridge(sessionId, emitUpdate, options?.watchSubagents)
      return {
        describeCommand: ({ name }) => {
          if (/^skill:\S+$/.test(name)) return { skill: true }
          if (name === 'compact') return { argsAsMessage: true }
          return kimiControlCommands.has(name) ? undefined : { submitAsMessage: true }
        },
        postSettleContinuation: true,
        observeUpdate: (update) => subagents.observeUpdate(update),
        close: () => subagents.close()
      }
    }
  }
}

export const kimiAcpAdapter: AcpHarnessAdapter = createKimiAcpAdapter()
