/** Read-only DataApi schemas for privacy redaction settings, overview, request logs, and aggregated values. */

import * as z from 'zod'

import {
  type RedactionAuditRecord,
  type RedactionEntries,
  RedactionLayerSchema,
  type RedactionDistinctValueItem,
  type RedactionOverviewStats,
  RedactionRequestSourceTypeSchema,
  RedactionRetentionDaysSchema,
  type RedactionValueHitRecord
} from '@shared/data/types/redaction'

export const RedactionOverviewQuerySchema = z.object({
  days: z.coerce.number().pipe(RedactionRetentionDaysSchema).default(30)
})
export type RedactionOverviewQuery = z.input<typeof RedactionOverviewQuerySchema>

export const RedactionListQuerySchema = z.object({
  days: z.coerce.number().pipe(RedactionRetentionDaysSchema).default(30),
  layer: RedactionLayerSchema.optional(),
  sourceType: RedactionRequestSourceTypeSchema.optional(),
  providerId: z.string().min(1).optional(),
  limit: z.coerce.number().int().positive().max(200).optional(),
  offset: z.coerce.number().int().nonnegative().optional()
})
export type RedactionListQuery = z.input<typeof RedactionListQuerySchema>

export interface RedactionRequestDetailResponse {
  request: RedactionAuditRecord
  hits: RedactionValueHitRecord[]
}

export interface RedactionAuditSchemas {
  '/redaction/entries': { GET: { response: RedactionEntries } }
  '/redaction/overview': {
    GET: {
      query?: RedactionOverviewQuery
      response: RedactionOverviewStats
    }
  }
  '/redaction/requests': {
    GET: {
      query?: RedactionListQuery
      response: RedactionAuditRecord[]
    }
  }
  '/redaction/requests/:id': {
    GET: {
      params: { id: string }
      response: RedactionRequestDetailResponse | null
    }
  }
  '/redaction/values': {
    GET: {
      query?: RedactionListQuery
      response: RedactionDistinctValueItem[]
    }
  }
}
