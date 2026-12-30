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

export const GitHubPrUpdatedPayloadSchema = z.object({
  host: z.string().optional(),
  owner: z.string().optional(),
  repo: z.string().optional(),
  number: z.number().int().positive().optional(),
  workspacePath: z.string().optional()
})
export type GitHubPrUpdatedPayload = z.infer<typeof GitHubPrUpdatedPayloadSchema>

export const GitHubPrMergedPayloadSchema = z.object({
  host: z.string().optional(),
  owner: z.string().optional(),
  repo: z.string().optional(),
  number: z.number().int().positive(),
  workspacePath: z.string().optional()
})
export type GitHubPrMergedPayload = z.infer<typeof GitHubPrMergedPayloadSchema>

export const GitHubAuthChangedPayloadSchema = z.object({
  host: z.string().min(1),
  authenticated: z.boolean(),
  username: z.string().nullable()
})
export type GitHubAuthChangedPayload = z.infer<typeof GitHubAuthChangedPayloadSchema>

export const GitHubRepoListUpdatedPayloadSchema = z.object({
  host: z.string().optional()
})
export type GitHubRepoListUpdatedPayload = z.infer<typeof GitHubRepoListUpdatedPayloadSchema>

export const GitHubIssueUpdatedPayloadSchema = z.object({
  host: z.string().optional(),
  owner: z.string().optional(),
  repo: z.string().optional(),
  number: z.number().int().positive().optional()
})
export type GitHubIssueUpdatedPayload = z.infer<typeof GitHubIssueUpdatedPayloadSchema>

/** Schema-validated semantic events emitted after server cache mutations complete. */
export const githubEvents = defineEvents(pluginIdentity.id, {
  'github.pr.sessions.changed': {
    schema: GitHubPrUpdatedPayloadSchema.pick({ host: true, owner: true, repo: true, number: true }).required()
  },
  'github.pr.updated': { schema: GitHubPrUpdatedPayloadSchema },
  'github.pr.merged': { schema: GitHubPrMergedPayloadSchema },
  'github.auth.changed': { schema: GitHubAuthChangedPayloadSchema },
  'github.repo_list.updated': { schema: GitHubRepoListUpdatedPayloadSchema },
  'github.issue.updated': { schema: GitHubIssueUpdatedPayloadSchema }
})
