import * as z from 'zod'

import { runUsageCommand, type LaunchSpec, type SpawnStdio } from '@cherrystudio/agent-runtime/stdio'

export { readMuseSubscriptionUsage } from './accountUsage'

const skills = z.object({
  skills: z.array(
    z.object({
      id: z.string(),
      description: z.string().nullish(),
      short_description: z.string().nullish(),
      activation: z.string()
    })
  )
})

export async function readMuseSkills(launch: LaunchSpec, spawn: SpawnStdio, signal: AbortSignal) {
  const result = await runUsageCommand(
    { ...launch, args: ['skills', 'list', '--enabled-only', '--json'] },
    spawn,
    AbortSignal.any([signal, AbortSignal.timeout(8000)])
  )
  if (!result.ok) return []
  return skills
    .parse(JSON.parse(result.stdout))
    .skills.flatMap((skill) =>
      ['on', 'name-only', 'user-invocable-only'].includes(skill.activation)
        ? [{ name: skill.id, description: skill.short_description ?? skill.description ?? '' }]
        : []
    )
}
