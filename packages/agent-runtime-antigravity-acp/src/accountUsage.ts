import * as z from 'zod'

import type { SubscriptionUsageResult } from '@cherrystudio/agent-runtime'
import { runUsageCommand, type LaunchSpec, type SpawnStdio } from '@cherrystudio/agent-runtime/stdio'

const bucketSchema = z.object({
  id: z.string().optional(),
  name: z.string(),
  window: z.string().optional(),
  remaining_fraction: z.number().min(0).max(1).optional(),
  reset_time: z.string().nullish()
})

const usageReply = z.object({
  status: z.literal('SUCCESS'),
  num_turns: z.literal(0).optional(),
  command: z.object({
    name: z.literal('usage'),
    data: z.object({
      groups: z.array(
        z.object({
          name: z.string(),
          buckets: z.array(bucketSchema).optional().default([])
        })
      )
    })
  })
})

export async function readAntigravitySubscriptionUsage(
  launch: LaunchSpec,
  spawn: SpawnStdio,
  signal: AbortSignal
): Promise<SubscriptionUsageResult> {
  const env = launch.env
  if (
    env.GEMINI_API_KEY ||
    env.GOOGLE_API_KEY ||
    env.GOOGLE_APPLICATION_CREDENTIALS ||
    env.GOOGLE_CLOUD_PROJECT ||
    env.GEMINI_HOME
  ) {
    return { status: 'unsupported' }
  }

  const output = await runUsageCommand({ ...launch, args: ['usage', '--json'] }, spawn, signal)
  if (!output.ok) {
    const combined = `${output.stdout}\n${output.stderr}`
    if (/please sign in|authentication required|not signed in|not logged in/i.test(combined)) {
      return { status: 'signed-out' }
    }
    if (
      /(?:unexpected argument|flags? provided but not defined|unknown (?:sub)?command|unrecognized (?:sub)?command|usage of agy:)/i.test(
        combined
      )
    ) {
      return { status: 'unsupported' }
    }
    return { status: 'unavailable' }
  }

  let raw: unknown
  try {
    raw = JSON.parse(output.stdout)
  } catch {
    return { status: 'unavailable' }
  }
  const parsed = usageReply.safeParse(raw)
  if (!parsed.success) return { status: 'unavailable' }

  const groups = parsed.data.command.data.groups
  const hasBuckets = groups.some((group) => group.buckets.length > 0)
  const windows = groups.flatMap((group, groupIndex) =>
    group.buckets.flatMap((bucket, index) => {
      if (bucket.remaining_fraction === undefined) return []
      const end = Date.parse(bucket.reset_time ?? '')
      return [
        {
          id: `${groupIndex}:${bucket.id ?? index}`,
          label: bucket.name.replace(/\s+remaining$/i, ''),
          groupLabel: group.name,
          usedRatio: 1 - bucket.remaining_fraction,
          durationMinutes: bucket.window === '5h' ? 300 : bucket.window === 'weekly' ? 7 * 1440 : undefined,
          resetsAt: Number.isFinite(end) && end > 0 ? end : undefined
        }
      ]
    })
  )

  if (windows.length) return { status: 'available', readAt: Date.now(), windows }
  return groups.length > 0 && !hasBuckets ? { status: 'unsupported' } : { status: 'unavailable' }
}
