import * as z from 'zod'

import type { GenUiInput } from '@cherrystudio/gen-ui-protocol'
import type { CherryUIMessage, MessageSnapshot } from '@shared/data/types/message'
import { type UniqueModelId, UniqueModelIdSchema } from '@shared/data/types/model'

import { AgentWorkspaceNameSchema } from './agentWorkspaces'
import { PaPermissionModeSchema, type PaSettingsSchemas } from './paSettings'

export const ProjectPolicyOverrideSchema = z.strictObject({
  permissionMode: PaPermissionModeSchema.optional(),
  mcps: z.array(z.string().min(1)).optional(),
  disabledTools: z.array(z.string().min(1)).optional()
})
export type ProjectPolicyOverride = z.infer<typeof ProjectPolicyOverrideSchema>

export const ProjectRuleProposalSchema = z.strictObject({
  id: z.string().min(1),
  source: z.enum(['steer', 'approval_denied']),
  proposedRule: z.string().min(1),
  workRef: z.string().min(1).optional(),
  createdAt: z.number().int().nonnegative()
})
export type ProjectRuleProposal = z.infer<typeof ProjectRuleProposalSchema>

export const ResolveProjectRuleProposalSchema = z.strictObject({
  action: z.enum(['accept', 'dismiss']),
  ruleText: z.string().trim().min(1).max(500).optional(),
  expectedRevision: z.int().positive().optional()
})
export type ResolveProjectRuleProposal = z.infer<typeof ResolveProjectRuleProposalSchema>

export const ProjectStateSchema = z.enum(['active', 'paused', 'archived'])
export type ProjectScope = {
  workspaceId: string
  name: string
  instructions: string
  policyOverride?: ProjectPolicyOverride | null
  ruleProposals?: ProjectRuleProposal[]
  state: z.infer<typeof ProjectStateSchema>
  revision: number
  binding: 'unbound' | 'bound' | 'needs_repair'
  managed: boolean
  schedulingEnabled?: true
}

export const EnableProjectSchema = z.strictObject({ workspaceId: z.string().min(1) })
export const CreateManagedProjectSchema = z.strictObject({ name: AgentWorkspaceNameSchema, operationKey: z.uuid() })
export type CreateManagedProject = z.infer<typeof CreateManagedProjectSchema>
export type EnableProject = z.infer<typeof EnableProjectSchema>
export const UpdateProjectSchema = z
  .strictObject({
    expectedRevision: z.int().nonnegative(),
    name: AgentWorkspaceNameSchema.optional(),
    instructions: z.string().optional(),
    policyOverride: ProjectPolicyOverrideSchema.nullable().optional(),
    state: ProjectStateSchema.optional()
  })
  .refine(({ expectedRevision, name, instructions, policyOverride, state }) =>
    expectedRevision === 0
      ? !!instructions?.trim() && state === undefined
      : name !== undefined || instructions !== undefined || policyOverride !== undefined || state !== undefined
  )
export type UpdateProject = z.infer<typeof UpdateProjectSchema>

export const ProjectQuerySchema = EnableProjectSchema.partial()
export type ProjectQuery = z.infer<typeof ProjectQuerySchema>

export const CoordinatorQuerySchema = z.strictObject({ coordinatorWorkspaceId: z.string().min(1).optional() })
export type CoordinatorQuery = z.infer<typeof CoordinatorQuerySchema>

export const ConversationQuerySchema = CoordinatorQuerySchema.extend({
  limit: z.coerce.number().int().positive().max(500).optional(),
  before: z.coerce.number().int().positive().optional()
})
export type ConversationQuery = z.infer<typeof ConversationQuerySchema>

export type PersonalAssistantBinding = {
  agentId: string
  mainSessionId: string
}

export type CoordinatorBindingStatus =
  | { status: 'unbound' }
  | { status: 'bound'; binding: PersonalAssistantBinding }
  | { status: 'needs_repair'; canRestore: boolean }

export type WorkSelection = { workRef: string; expectedRevision: number }
export type WorkArtifact = { fileEntryId: string; name: string; mediaType: string; position?: number }
export type WorkWorktreeData = {
  environmentId: string
  sessionId: string
  path: string
  repoRoot?: string
  branch?: string
  baseRef?: string
  releasedAt: number | null
}
export type WorkCardData = {
  workRef: string
  workspaceId?: string
  revision: number
  title: string
  owner: string
  status: 'accepted' | 'running' | 'completed' | 'failed' | 'cancelled' | 'blocked'
  blocker?: 'unavailable' | 'needs_review' | 'execution_failed' | 'approval' | 'awaiting_approval' | 'awaiting_answer'
  stalled?: true
  artifacts: WorkArtifact[]
  worktree?: WorkWorktreeData
  continuation?: CoordinatorQuery
  createdAt: number
}

export type QuietHoursBriefItem = {
  id: string
  title?: string
  text: string
  workspaceId?: string
  attachments?: WorkArtifact[]
  createdAt: number
}

export type PaEventSubscriptionReceipt = {
  lastTriggeredAt?: number
  lastOutcome?: 'notified' | 'quiet_hours' | 'no_change' | 'failed'
  notifiedCount: number
  quietHoursCount: number
  suppressedCount: number
}

export type PaEventSubscriptionItem = {
  id: string
  serverId: string
  serverName?: string
  eventType: string
  enabled: boolean
  notifyDuringQuietHours: boolean
  receipt: PaEventSubscriptionReceipt
  createdAt: number
}

export const UpdatePaEventSubscriptionSchema = z.strictObject({
  notifyDuringQuietHours: z.boolean()
})
export type UpdatePaEventSubscription = z.infer<typeof UpdatePaEventSubscriptionSchema>

export interface AssistantEntry {
  id: string
  /** First public declaration of a contiguous answer. Only adjacent entries may share a display row. */
  replyGroupId?: string
  messageSnapshot?: MessageSnapshot
  modelId?: string
  kind: 'input' | 'answer' | 'progress' | 'notice'
  text: string
  createdAt: number
  attachments: WorkArtifact[]
  workspaceFiles?: string[]
  workspaceId?: string
  workRef?: string
  revision?: number
  genUi?: GenUiInput
  navigation?: { path: string; query?: Record<string, string> }
  state?: 'processing' | 'retry'
  activity?: string
  briefItems?: QuietHoursBriefItem[]
  quietHoursOverrideSubscriptionId?: string
}

export const MAX_COORDINATOR_ACTIVITY_LENGTH = 80

export function normalizeCoordinatorActivityLabel(raw: string | undefined): string {
  if (!raw || /[\r\n\u2028\u2029]/u.test(raw)) return ''
  const trimmed = raw.trim()
  return trimmed.length > 0 && trimmed.length <= MAX_COORDINATOR_ACTIVITY_LENGTH ? trimmed : ''
}

export type AssistantConversation = {
  schedulingEnabled?: true
  entries: AssistantEntry[]
  work: WorkCardData[]
  hasMore?: boolean
  nextBefore?: number
}

export type AssistantDestination =
  | { kind: 'ordinary' }
  | { kind: 'unavailable' }
  | { kind: 'personal-assistant' }
  | { kind: 'work-card'; workRef: string; workspaceId?: string }

export const WorkModelQuerySchema = ProjectQuerySchema.extend({ expectedRevision: z.int().positive() })
export const UpdateWorkModelSchema = WorkModelQuerySchema.extend({
  expectedVersion: z.string().min(1),
  model: UniqueModelIdSchema.nullable()
})
export type UpdateWorkModel = z.infer<typeof UpdateWorkModelSchema>
export type WorkModel = {
  source: 'worker' | 'ordinary' | 'external' | 'coordinator'
  model: UniqueModelId | null
  recordedModel?: UniqueModelId
  version?: string
  overridden?: boolean
  canReset?: boolean
}

export const WorkProcessQuerySchema = WorkModelQuerySchema.extend({
  workerRef: z.string().min(1).optional(),
  childPath: z.array(z.string().min(1)).min(1).optional(),
  before: z.string().min(1).optional()
}).refine(({ childPath, workerRef, before }) => (childPath ? !!workerRef : !workerRef && !before))
export type WorkProcessQuery = z.infer<typeof WorkProcessQuerySchema>
export type WorkProcessRun = {
  workRef: string
  revision: number
  title: string
  status: WorkCardData['status']
  topicId: string
  messages: CherryUIMessage[]
}
export type WorkProcess = { delivered: boolean; runs: WorkProcessRun[]; olderCursor?: string }

export type ProjectOnboardingRecon = {
  workspaceId: string
  name: string
  isGitRepo: boolean
  branch?: string
  dirtyFileCount: number
  recentCommits: string[]
  stack: string[]
  hasAgentInstructions: boolean
  readmeSummary?: string
  openTodos: string[]
}

export const CatchUpQuerySchema = z.strictObject({
  since: z.coerce.number().int().nonnegative().optional()
})
export type CatchUpQuery = z.infer<typeof CatchUpQuerySchema>

export type PaCatchUpProjectUpdate = {
  workspaceId: string
  name: string
  branch?: string
  dirtyFileCount: number
  recentCommits: string[]
}

export type PaCatchUpDigest = {
  generatedAt: number
  since?: number
  unmergedWorktrees: Pick<WorkCardData, 'workRef' | 'workspaceId' | 'title' | 'status' | 'createdAt'>[]
  stalledWorks: Pick<WorkCardData, 'workRef' | 'workspaceId' | 'title' | 'status' | 'createdAt'>[]
  projectUpdates: PaCatchUpProjectUpdate[]
  totalItems: number
}

export type PersonalAssistantSchemas = PaSettingsSchemas & {
  '/pa/works/:id/process': {
    GET: { params: { id: string }; query: WorkProcessQuery; response: WorkProcess }
  }
  '/pa/works/:id/model': {
    GET: { params: { id: string }; query: z.infer<typeof WorkModelQuerySchema>; response: WorkModel }
    PUT: { params: { id: string }; body: UpdateWorkModel; response: void }
  }
  '/pa/scopes': { GET: { response: ProjectScope[] } }
  '/pa/projects': { POST: { body: EnableProject; response: ProjectScope } }
  '/pa/projects/:workspaceId': {
    PUT: { params: { workspaceId: string }; body: UpdateProject; response: ProjectScope }
  }
  '/pa/projects/:workspaceId/recon': {
    GET: { params: { workspaceId: string }; response: ProjectOnboardingRecon }
  }
  '/pa/projects/:workspaceId/proposals/:proposalId': {
    POST: {
      params: { workspaceId: string; proposalId: string }
      body: ResolveProjectRuleProposal
      response: ProjectScope
    }
  }
  '/pa/scopes/binding-status': {
    GET: { query?: ProjectQuery; response: CoordinatorBindingStatus }
  }
  '/pa/scopes/ensure': {
    POST: { body: ProjectQuery | undefined; response: PersonalAssistantBinding }
  }
  '/pa/conversation': {
    GET: { query?: ConversationQuery; response: AssistantConversation }
  }
  '/pa/works': {
    GET: { query?: ProjectQuery; response: WorkCardData[] }
  }
  '/pa/works/:id': {
    GET: { params: { id: string }; query?: ProjectQuery; response: WorkCardData }
  }
  '/pa/entry/:sessionId': {
    GET: { params: { sessionId: string }; response: AssistantDestination }
  }
  '/pa/event-subscriptions': {
    GET: { response: PaEventSubscriptionItem[] }
  }
  '/pa/event-subscriptions/:id': {
    PATCH: { params: { id: string }; body: UpdatePaEventSubscription; response: PaEventSubscriptionItem }
  }
  '/pa/catch-up': {
    GET: { query?: CatchUpQuery; response: PaCatchUpDigest }
  }
}
