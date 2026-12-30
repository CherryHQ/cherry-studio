import * as z from 'zod'

import {
  AccountIssueScopeSchema,
  AccountIssueSortSchema,
  AccountIssueStateFilterSchema,
  AccountPrFilterSchema,
  AccountPrStateFilterSchema,
  AccountPrSortSchema,
  AccountPrDraftFilterSchema,
  AccountPrReviewFilterSchema,
  AccountPrChecksFilterSchema
} from './rpcContract'

const value = z.string().max(256)
export const listViewSchema = z.discriminatedUnion('route', [
  z.strictObject({
    route: z.literal('inbox'),
    mode: z.enum(['grouped', 'flat', 'stack']),
    preferences: z.strictObject({
      filter: AccountPrFilterSchema,
      sort: AccountPrSortSchema,
      stateFilter: AccountPrStateFilterSchema,
      clientFilters: z.strictObject({
        repo: value.optional(),
        author: value.optional(),
        labels: z.array(value).max(100).readonly(),
        draft: AccountPrDraftFilterSchema,
        review: AccountPrReviewFilterSchema,
        checks: AccountPrChecksFilterSchema
      })
    })
  }),
  z.strictObject({
    route: z.literal('issues'),
    mode: z.enum(['grouped', 'flat']),
    preferences: z.strictObject({
      scope: AccountIssueScopeSchema,
      sort: AccountIssueSortSchema,
      stateFilter: AccountIssueStateFilterSchema,
      selectedRepo: value.nullable(),
      selectedLabel: value.nullable()
    })
  })
])
export type ListView = z.infer<typeof listViewSchema>
