import { runUsageCommand, type LaunchSpec, type SpawnStdio } from '@cherrystudio/agent-runtime/stdio'

export { readQoderSubscriptionUsage } from './accountUsage'

export async function readQoderSkills(launch: LaunchSpec, spawn: SpawnStdio, signal: AbortSignal) {
  const result = await runUsageCommand(
    { ...launch, args: ['skills', 'list', '--all'] },
    spawn,
    AbortSignal.any([signal, AbortSignal.timeout(18_000)])
  )
  if (!result.ok) return []
  const rows =
    /^([a-z0-9-]+) \[(?:on|name-only|user-invocable-only)\](?: \[[^\r\n]+\])*\r?\n {2}Description: ([\s\S]*?)\r?\n {2}Location:/gm
  return [...result.stdout.matchAll(rows)].map(([, name, description]) => ({ name, description }))
}
