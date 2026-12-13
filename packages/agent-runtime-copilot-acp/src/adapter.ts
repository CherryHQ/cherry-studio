import * as z from 'zod'

import { jsonModelField } from '@cherrystudio/agent-runtime-acp/profile'
import type { AcpHarnessAdapter } from '@cherrystudio/agent-runtime-acp/v1'
import { runUsageCommand, type LaunchSpec, type SpawnStdio } from '@cherrystudio/agent-runtime/stdio'

import { projectCopilotToolCall } from './tools'

export { readCopilotAccount, readCopilotSubscriptionUsage } from './accountUsage'

const copilotMessageCommands = new Set(['blame', 'init', 'research', 'review', 'rubber-duck', 'security-review'])

export const copilotAcpAdapter: AcpHarnessAdapter = {
  projectToolCall: projectCopilotToolCall,
  bind: () => ({
    describeCommand: ({ name }) => {
      if (name === 'compact' || name === 'fleet') return { argsAsMessage: true }
      return copilotMessageCommands.has(name) ? { submitAsMessage: true } : undefined
    }
  })
}

export const copilotModelProfile = jsonModelField('copilot-settings', 'model')

const skills = z.array(z.object({ name: z.string(), description: z.string(), enabled: z.boolean() }))

export async function readCopilotSkills(launch: LaunchSpec, spawn: SpawnStdio, signal: AbortSignal) {
  const result = await runUsageCommand(
    { ...launch, args: ['--no-auto-update', 'skill', 'list', '--json'] },
    spawn,
    AbortSignal.any([signal, AbortSignal.timeout(8000)])
  )
  if (!result.ok) return []
  return skills.parse(JSON.parse(result.stdout)).filter(({ enabled }) => enabled)
}
