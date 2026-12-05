import { runUsageCommand, type LaunchSpec, type SpawnStdio } from '@cherrystudio/agent-runtime/stdio'

import { readAmpSubscriptionUsage } from './accountUsage'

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
