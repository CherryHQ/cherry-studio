import * as z from 'zod'

import { defineEvents } from '@cherrystudio/plugin-sdk'

import { pluginIdentity } from './identity'

export const GITHUB_CLONE_PROGRESS_EVENT = 'github.repo.clone.progress'

export interface GitHubCloneProgressPayload {
  readonly operationId: string
  readonly statusLine?: string
  readonly percent?: number
  readonly logLines?: readonly string[]
}

const prChangedPayloadSchema = z.object({
  host: z.string().optional(),
  owner: z.string().optional(),
  repo: z.string().optional(),
  number: z.number().int().positive().optional(),
  workspacePath: z.string().optional(),
  state: z.enum(['OPEN', 'MERGED', 'CLOSED']).optional(),
  isDraft: z.boolean().optional(),
  updatedAt: z.string().optional()
})

export const githubEvents = defineEvents(pluginIdentity.id, {
  'pr.updated': {
    visibility: 'public',
    schema: prChangedPayloadSchema
  },
  'pr.merged': {
    visibility: 'public',
    schema: prChangedPayloadSchema
  },
  'auth.changed': {
    visibility: 'private',
    schema: z.object({
      host: z.string(),
      username: z.string().nullable().optional(),
      authenticated: z.boolean()
    })
  },
  'repo_list.updated': {
    visibility: 'private',
    schema: z.object({
      host: z.string().optional()
    })
  }
} as const)
