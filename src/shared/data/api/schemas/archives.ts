import * as z from 'zod'

import type { CursorPaginationResponse } from '../types'

export const RETENTION_ARCHIVE_DOMAINS = ['topics', 'assistants', 'agents', 'sessions', 'paintings', 'files'] as const
export const ARCHIVE_DOMAINS = [...RETENTION_ARCHIVE_DOMAINS, 'providers', 'models'] as const

export type ArchiveDomain = (typeof ARCHIVE_DOMAINS)[number]

export interface ArchiveEntry {
  id: string
  entityId: string
  domain: ArchiveDomain
  name: string
  /** Name of the owning assistant (topics), agent (sessions), or provider (models); null for ownerless domains. */
  parentName: string | null
  deletedAt: number
}

export const ListArchivesQuerySchema = z.strictObject({
  domain: z.enum(ARCHIVE_DOMAINS).optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().positive().max(200).default(20)
})

export type ArchiveSchemas = {
  '/archives': {
    GET: {
      query: { domain?: ArchiveDomain; cursor?: string; limit?: number }
      response: CursorPaginationResponse<ArchiveEntry>
    }
  }
}
