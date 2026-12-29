import type { AcpHarnessAdapter } from '@cherrystudio/agent-runtime-acp/v1'
import { runUsageCommand, type LaunchSpec, type SpawnStdio } from '@cherrystudio/agent-runtime/stdio'

import { readAmpSubscriptionUsage } from './accountUsage'
import { projectAmpToolCall } from './tools'

const ampMessageCommands = new Set(['init', 'refactor-commits', 'review', 'ship', 'update-base'])

export const ampAcpAdapter: AcpHarnessAdapter = {
  projectToolCall: projectAmpToolCall,
  bind: () => ({
    describeCommand: ({ name }) => (ampMessageCommands.has(name) ? { submitAsMessage: true } : undefined)
  })
}

export const ampSubscriptionUsage = { transport: 'terminal', read: readAmpSubscriptionUsage } as const

export async function readAmpSkills(launch: LaunchSpec, spawn: SpawnStdio, signal: AbortSignal) {
  const result = await runUsageCommand(
    { ...launch, args: ['skills', 'list', '--json'] },
    spawn,
    AbortSignal.any([signal, AbortSignal.timeout(18_000)])
  )
  if (!result.ok) return []
  const { skills } = JSON.parse(result.stdout)
  if (!Array.isArray(skills)) return []
  return skills.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || !('name' in entry)) return []
    if (typeof entry.name !== 'string' || !/^[\w.-]+(?::[\w.-]+)*$/.test(entry.name)) return []
    return [
      {
        name: entry.name,
        description: 'description' in entry && typeof entry.description === 'string' ? entry.description : ''
      }
    ]
  })
}
