import { tomlModelField } from '@cherrystudio/agent-runtime-acp/profile'
import { readCachedAcpAccount, type AcpAccountReader, type AcpHarnessAdapter } from '@cherrystudio/agent-runtime-acp/v1'

export const readKimiAccount: AcpAccountReader = async (agent, response, { env }) => {
  if (env.KIMI_API_KEY || env.KIMI_CODE_API_KEY) return { status: 'unknown' }
  return readCachedAcpAccount(agent, response, 'login')
}

export const kimiModelProfile = tomlModelField('kimi-config', 'default_model')

const kimiControlCommands = new Set(['clear', 'help', 'mcp', 'new', 'plan', 'status', 'tasks', 'usage'])

export const kimiAcpAdapter: AcpHarnessAdapter = {
  bind: () => ({
    describeCommand: ({ name }) => {
      if (/^skill:\S+$/.test(name)) return { skill: true }
      if (name === 'compact') return { argsAsMessage: true }
      return kimiControlCommands.has(name) ? undefined : { submitAsMessage: true }
    }
  })
}
