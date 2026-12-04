import * as z from 'zod'

import { jsonModelField } from '@cherrystudio/agent-runtime-acp/profile'
import { runUsageCommand, type LaunchSpec, type SpawnStdio } from '@cherrystudio/agent-runtime/stdio'

export { readCopilotAccount, readCopilotSubscriptionUsage } from './accountUsage'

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
