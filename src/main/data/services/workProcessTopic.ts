import * as z from 'zod'

import { type WorkProcessQuery, WorkProcessQuerySchema } from '@shared/data/api/schemas/personalAssistant'

// A work topic identifies a view for deferred output, images and caching. It never grants session access.
const PREFIX = 'pa-work:'
const scope = z.object({ ref: z.string().min(1), worker: z.string().min(1), query: WorkProcessQuerySchema })

export function workProcessTopic(
  ref: string,
  { workspaceId, expectedRevision, childPath }: WorkProcessQuery,
  worker: string
) {
  const query = { workspaceId, expectedRevision, ...(childPath && { workerRef: worker, childPath }) }
  return PREFIX + JSON.stringify({ ref, worker, query })
}

export function isWorkProcessTopic(topic: string) {
  return topic.startsWith(PREFIX)
}

export function parseWorkProcessTopic(topic: string) {
  try {
    const result = scope.safeParse(JSON.parse(topic.slice(PREFIX.length)))
    return result.success ? result.data : undefined
  } catch {
    return undefined
  }
}
