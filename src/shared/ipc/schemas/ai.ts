import type { EmbeddingModelUsage, LanguageModelUsage, ModelMessage } from 'ai'
import * as z from 'zod'

import type { RuntimeAccountResult, SubscriptionUsageResult } from '@cherrystudio/agent-runtime'
import { CanonicalToolCallSchema } from '@cherrystudio/agent-runtime/tools'
import { imageParamsSchema } from '@cherrystudio/provider-registry'
import type { AgentAttachmentSelection } from '@cherrystudio/remote-protocol/agent'
import { AgentConfigChangePreviewSchema } from '@shared/ai/agentConfigToolOutput'
import { agentImportSnapshotSchema, type AgentImportSnapshot } from '@shared/ai/agentImport'
import type { AgentDelegationSnapshot } from '@shared/ai/agentSessionDelivery'
import type { ClaudeCodeBinaryStatus } from '@shared/ai/claudeCodeBinary'
import type { ComposerFollowupQueueItem } from '@shared/ai/composerFollowups'
import {
  LocalAgentAccountSchema,
  LocalAgentConfigurationSchema,
  LocalAgentLaunchSettingsSchema,
  LocalAgentInstallResultSchema,
  LocalAgentModelCatalogSchema,
  LocalAgentTerminalLoginSchema,
  LocalAgentUninstallResultSchema,
  LocalAgentUninstallComponentSchema,
  LocalAgentCheckResultSchema,
  type LocalAgentSessionInfo,
  type LocalAgentSessionView,
  type LocalAgentNotice,
  type LocalAgentDetection
} from '@shared/ai/localAgent'
import type { ProjectionNotification, MessageProjectionView, ProjectionTarget } from '@shared/ai/messageProjection'
import { AskUserQuestionResponseSchema, PersonalAssistantQuestionPreviewSchema } from '@shared/ai/nativeInteraction'
import { ProfileStarterModeSchema, ProfileStartersSchema } from '@shared/ai/profileStarters'
import type {
  AiStreamAttachResponse,
  AiStreamOpenResponse,
  AiToolApprovalRespondRequest,
  AiToolApprovalRespondResponse,
  AiToolResultRequest,
  AiToolResultResponse,
  StreamChunkPayload,
  StreamDonePayload,
  StreamErrorPayload
} from '@shared/ai/transport'
import { AgentChannelDraftSchema } from '@shared/data/api/schemas/agentChannels'
import {
  AgentBaseSchema,
  AgentEntitySchema,
  AgentSkillIdSetSchema,
  CreateLocalAgentBindingSchema,
  ScheduledTaskEntitySchema,
  TimeoutMinutesAtomSchema,
  UpdateAgentSchema,
  UpdateLocalAgentBindingSchema
} from '@shared/data/api/schemas/agents'
import {
  AgentSessionEntitySchema,
  type ReusableAgentSessionPlaceholdersResponse,
  ReuseOrCreateAgentSessionSchema
} from '@shared/data/api/schemas/agentSessions'
import {
  AgentSessionWorkspaceSourceSchema,
  AgentWorkspaceCreateDefaultsSchema,
  AgentWorkspaceEntitySchema,
  CreateEmptyAgentWorkspaceSchema,
  RegisterAgentWorkspaceSchema
} from '@shared/data/api/schemas/agentWorkspaces'
import { JobScheduleNameAtomSchema, TimeTriggerSchema } from '@shared/data/api/schemas/jobs'
import { type PlanCardData, PlanChangeInputSchema } from '@shared/data/api/schemas/paSchedules'
import {
  CoordinatorQuerySchema,
  CreateManagedProjectSchema,
  type PersonalAssistantBinding,
  ProjectQuerySchema,
  type ProjectScope
} from '@shared/data/api/schemas/personalAssistant'
import { CreateTopicSchema } from '@shared/data/api/schemas/topics'
import { CleanupPolicySchema, type FileEntry, FileEntryIdSchema, FileEntrySchema } from '@shared/data/types/file'
import type { CherryMessagePart } from '@shared/data/types/message'
import {
  ImageGenerationModeSchema,
  ModelSchema,
  ServiceTierSelectionSchema,
  UniqueModelIdSchema
} from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import { ReasoningEffortOptionSchema } from '@shared/types/aiSdk'
import { AbsoluteFilePathSchema, FileTypeSchema } from '@shared/types/file'
import {
  LOCAL_AGENT_WEB_UI_IDS,
  type ManagedToolStatusState,
  type CodeBuddyWebUiStatus
} from '@shared/types/managedTool'

import { defineRoute } from '../define'
import { WorkspaceEnvironmentReleaseOptionSchema, WorkspaceEnvironmentReleaseRiskSchema } from './agent'
import { uint8ArraySchema } from './common'
import { ImageBytesSchema } from './entityImage'

/**
 * AI IPC schemas — `AiService`'s non-streaming model operations (text/embedding/image
 * generation, model probe, model listing) plus the `AiStreamManager` streaming-chat
 * link (open/attach/detach/abort requests + chunk/done/error events). Each route
 * delegates to a stateful service method in main.
 *
 * Routes are namespaced `ai.<subdomain>[.<resource>].<verb>` — the subtree groups by
 * domain, not by owning service: `text` / `embedding` / `image` (one-shot calls by
 * output modality), `provider.model` (catalog + probe), `stream` (chat link and its
 * events), `tool` (deferred results, approvals), `agent.session` / `agent.task`,
 * and `topic` (auto-naming events).
 *
 * Inputs mirror the **wire shape** the renderer actually sends, i.e. the
 * clone-safe subset of the in-process request types: the in-process-only
 * `AbortSignal`, `callOverrides` (an AI SDK `ToolSet`, not structured-clone-safe),
 * and main-internal `contextOwner` are deliberately absent. Outputs reuse the canonical entity schemas
 * (`FileEntrySchema`, `ModelSchema`) where they exist and `z.custom<T>()` for opaque
 * AI SDK / transport types (usage, stream responses) — the router never parses
 * `output`, and these are built by trusted main, so a field mirror buys nothing
 * (see ipc-migration-guide.md).
 */

const localAgentRequestConfigSchema = LocalAgentConfigurationSchema.extend({ agentId: z.string().min(1).optional() })

export const CreateAgentCommandSchema = AgentBaseSchema.extend({
  model: UniqueModelIdSchema.nullable(),
  type: AgentEntitySchema.shape.type,
  localRuntime: CreateLocalAgentBindingSchema.optional(),
  avatarImage: ImageBytesSchema.optional(),
  /**
   * Create-only: ids of pre-existing global skills to enable for the new
   * Agent. Join rows are written in the same DB transaction as the Agent.
   */
  skillIds: AgentSkillIdSetSchema.optional(),
  /**
   * Create-only: channels owned by the new Agent, created in the same DB transaction.
   * QR-login channels are always created inactive.
   */
  channels: z.array(AgentChannelDraftSchema).optional()
}).refine(
  (value) =>
    value.type === 'local' ? !!value.localRuntime && value.model === null : !value.localRuntime && value.model !== null,
  { message: 'Local agents require localRuntime; provider agents require a model' }
)
export type CreateAgentCommand = z.infer<typeof CreateAgentCommandSchema>

/**
 * Agent scheduled-task command DTOs. The task *command* surface lives here on
 * IpcApi (`ai.agent.task.*` → AgentJobsService); the read surface stays on
 * DataApi (`GET /agents/:agentId/tasks…`). Entity/read-model schemas remain in
 * `@shared/data/api/schemas/agents` — only the command inputs are owned here.
 */
const agentTaskFormSchema = z.strictObject({
  name: JobScheduleNameAtomSchema,
  prompt: z.string().min(1),
  trigger: TimeTriggerSchema,
  workspace: AgentSessionWorkspaceSourceSchema,
  timeoutMinutes: TimeoutMinutesAtomSchema,
  /** Start every run from a fork of one bound conversation instead of empty context. Defaults to off. */
  reuseSession: z.boolean().optional(),
  /**
   * The Agent's conversation to bind when `reuseSession` is on. Omitted, the first run creates one; on
   * update, `null` drops the binding so the next run creates one.
   */
  reuseSessionId: z.string().min(1).optional(),
  channelIds: z.array(z.string()).optional()
})
export type AgentTaskForm = z.infer<typeof agentTaskFormSchema>

/** Edit-save patch: form fields only — pause/resume are separate commands, so no `enabled` here. */
const agentTaskPatchSchema = agentTaskFormSchema.partial().extend({
  reuseSessionId: z.string().min(1).nullable().optional()
})
export type AgentTaskPatch = z.infer<typeof agentTaskPatchSchema>

/** Task identity carried by every by-id command; `agentId` doubles as the ownership guard input. */
const agentTaskRefSchema = z.strictObject({
  agentId: z.string().min(1),
  taskId: z.string().min(1)
})

/** Clone-safe subset of `AiTransportOptions` (no signal). */
const aiTransportOptionsSchema = z.object({
  headers: z.record(z.string(), z.string().optional()).optional(),
  timeout: z.number().optional(),
  maxRetries: z.number().optional()
})

/** Clone-safe subset of `AiRequest` — the transport fields every modality shares. */
const aiRequestShape = {
  assistantId: z.string().optional(),
  // Strict `providerId::modelId` validation (separator at a real position, both
  // parts well-formed) — a malformed id is rejected here instead of throwing later
  // in `parseUniqueModelId`. The brand `z.custom<UniqueModelId>` alone only checked
  // string-ness, letting a bad id penetrate to the routing code.
  uniqueModelId: UniqueModelIdSchema.optional(),
  requestOptions: aiTransportOptionsSchema.optional()
}

/** Clone-safe subset of `AiChatRequest`; `conversation` is assigned by the handler. */
const aiChatRequestShape = {
  ...aiRequestShape,
  mcpToolIds: z.array(z.string()).optional()
}

const aiImagePayloadSchema = z.strictObject({
  ...aiRequestShape,
  prompt: z.string(),
  /**
   * The image-generation mode (which tab). A request property — NOT a param — so
   * main can derive per-model transport routing (`vendorTransport` → descriptor)
   * from the registry itself. Defaults to `generate` when absent.
   */
  mode: ImageGenerationModeSchema.optional(),
  /**
   * The canonical param bag, validated + coerced at the IPC boundary by the
   * catalog value schema — the router's `safeParse` yields a typed `ParamValues`
   * (non-catalog keys stripped). Per-model option/range constraints already ran
   * in the renderer's `buildParamsSchema`; this is the value-type gate.
   */
  paramValues: imageParamsSchema,
  /**
   * Per-attempt request timeout (ms) for the provider submit call. Omitted
   * means the transport default; bounded by the image job's 30-minute budget.
   */
  requestTimeoutMs: z
    .number()
    .int()
    .min(10_000)
    .max(30 * 60_000)
    .optional(),
  /** Attached images / mask are encoded file bytes (data URLs), not form params. */
  inputImages: z.array(z.string()).optional(),
  mask: z.string().optional(),
  // Required: the calling business feature decides the cleanup intent for the
  // generated OUTPUT entries (file-entry-cleanup.md §4.1) — main never defaults it.
  // It does not reach the job path's input / mask copies: those are transport
  // scratch owned by the job, pinned to `delete_when_unreferenced`.
  cleanupPolicy: CleanupPolicySchema
})

// Keep the public output named so declaration emit does not expose FileEntry's private path brand.
const aiImageOutputSchema: z.ZodType<{ files: FileEntry[] }> = z.object({ files: z.array(FileEntrySchema) })

const sessionRuntimeQuerySchema = z.strictObject({
  sessionId: z.string().min(1),
  coordinator: CoordinatorQuerySchema.optional()
})

const slashCommandResultSchema = z.strictObject({
  accepted: z.boolean(),
  notice: z
    .strictObject({
      severity: z.enum(['info', 'warning', 'error']),
      title: z.string(),
      description: z.string().optional()
    })
    .optional()
})

const personalAssistantSubmitInputSchema = z
  .strictObject({
    userMessageParts: z
      .array(
        z.discriminatedUnion('type', [
          z.strictObject({ type: z.literal('text'), text: z.string() }),
          z.strictObject({
            type: z.literal('file'),
            fileEntryId: FileEntryIdSchema,
            composerFileKind: z.literal('pasted-text').optional()
          }),
          z.strictObject({ type: z.literal('workspace-file'), id: z.uuid() })
        ])
      )
      .refine((parts) => parts.some((part) => part.type !== 'text' || part.text.trim()), {
        message: 'Expected text or an attachment'
      }),
    followUp: z.literal(true).optional(),
    commandName: z.literal('compact').optional(),
    reasoningEffort: ReasoningEffortOptionSchema.optional(),
    workRef: z.string().min(1).optional(),
    workspaceId: z.string().min(1).optional(),
    ...CoordinatorQuerySchema.shape,
    expectedRevision: z.int().positive().optional()
  })
  .refine((value) => (value.workRef === undefined) === (value.expectedRevision === undefined), {
    message: 'Work reference and expected revision must be supplied together'
  })

const personalAssistantApprovalPreviewSchema = z.discriminatedUnion('kind', [
  PersonalAssistantQuestionPreviewSchema,
  z.strictObject({
    kind: z.literal('shell'),
    shell: z.enum(['bash', 'powershell']),
    command: z.string(),
    cwd: z.string(),
    scope: z.enum(['sandbox', 'host']),
    timeoutSeconds: z.number().positive().optional(),
    risks: z.array(z.enum(['destructive', 'irreversible', 'network']))
  }),
  z.strictObject({
    kind: z.literal('dispatch-work'),
    effect: z.enum(['create', 'ordinary-conversation', 'revise', 'coordinate-project', 'transfer', 'new-worktree']),
    scope: z.enum(['private', 'workspace', 'ordinary']),
    agentName: z.string(),
    agentLabel: z.string().optional(),
    workTitle: z.string(),
    workRef: z.string().optional(),
    revision: z.int().positive().optional(),
    conversationName: z.string().optional(),
    conversationLabel: z.string().optional(),
    workingDirectory: z.string().optional(),
    instructions: z.array(z.string()),
    attachments: z.array(z.strictObject({ name: z.string(), position: z.int().positive().optional() }))
  }),
  z.strictObject({
    kind: z.literal('tool'),
    toolName: z.string().min(1),
    input: z.record(z.string(), z.json()),
    canonicalTool: CanonicalToolCallSchema
  }),
  z.strictObject({ kind: z.literal('preview-unavailable') })
])
export type PersonalAssistantApprovalPreview = z.infer<typeof personalAssistantApprovalPreviewSchema>

const personalAssistantApprovalSchema = z.strictObject({
  approvalId: z.string(),
  createdAt: z.number(),
  preview: personalAssistantApprovalPreviewSchema,
  source: z
    .strictObject({ workRef: z.string().min(1).optional(), workTitle: z.string(), agentName: z.string() })
    .optional()
})
export type PersonalAssistantApproval = z.infer<typeof personalAssistantApprovalSchema>

const aiStreamRegenerateShape = {
  trigger: z.literal('regenerate-message'),
  parentAnchorId: z.string().min(1),
  userMessageParts: z.never().optional(),
  targetMode: z.never().optional(),
  reasoningEffort: ReasoningEffortOptionSchema.optional(),
  serviceTier: ServiceTierSelectionSchema.optional(),
  fastMode: z.boolean().optional()
}

const mentionedModelIdsSchema = z
  .array(UniqueModelIdSchema)
  .refine((modelIds) => new Set(modelIds).size === modelIds.length, {
    message: 'mentionedModelIds must not contain duplicate model ids'
  })
  .optional()

const projectionTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('topic'), topicId: z.string().min(1) }),
  z.strictObject({ kind: z.literal('child'), sessionId: z.string().min(1), toolCallId: z.string().min(1) })
]) satisfies z.ZodType<ProjectionTarget>

const predictionRequest = z.strictObject({
  sessionId: z.string().min(1),
  replyId: z.string().min(1),
  requestId: z.uuid()
})

const composerFollowupItemInput = z.strictObject({
  topicId: z.string().min(1),
  id: z.uuid()
})
const composerFollowupDraftSchema = z.strictObject({
  text: z.string(),
  tokens: z.array(
    z.strictObject({
      id: z.string(),
      kind: z.string(),
      label: z.string(),
      icon: z.string().optional(),
      description: z.string().optional(),
      sourceMessageId: z.string().optional(),
      promptText: z.string().optional(),
      payload: z.unknown().optional(),
      index: z.number(),
      textOffset: z.number()
    })
  )
})
const composerQueuedAttachmentSchema = z.strictObject({
  fileTokenSourceId: z.string().min(1),
  path: AbsoluteFilePathSchema.optional(),
  data: uint8ArraySchema.optional(),
  previewUrl: z.string().optional(),
  name: z.string(),
  origin_name: z.string(),
  ext: z.string(),
  size: z.number().nonnegative(),
  type: FileTypeSchema,
  composerFileKind: z.literal('pasted-text').optional()
})
const composerMessagePartSchema = z.custom<CherryMessagePart>(
  (value) => typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string',
  { message: 'Expected a message part object' }
)

const composerFollowupPayloadSchema = z.strictObject({
  text: z.string(),
  userMessageParts: z.array(composerMessagePartSchema),
  attachments: z.array(composerQueuedAttachmentSchema).optional(),
  mentionedModels: mentionedModelIdsSchema,
  reasoningEffort: ReasoningEffortOptionSchema.optional(),
  reasoningEffortSelection: ReasoningEffortOptionSchema.optional(),
  serviceTier: ServiceTierSelectionSchema.optional(),
  fastMode: z.boolean().optional(),
  chatTarget: z
    .strictObject({
      parentAnchorId: z.string().nullable(),
      mode: z.enum(['active-path', 'reserved-branch'])
    })
    .optional()
})
const composerFollowupEditOutgoingSchema = z.strictObject({
  id: z.uuid(),
  draft: composerFollowupDraftSchema,
  payload: composerFollowupPayloadSchema
})

const AgentSessionForkTargetEnvironmentSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('inherit') }),
  z.strictObject({
    kind: z.literal('provision'),
    pluginId: z.string().trim().min(1),
    provisionerId: z.string().trim().min(1),
    options: z.json()
  })
])

export type AgentSessionForkTargetEnvironment = z.infer<typeof AgentSessionForkTargetEnvironmentSchema>

export const aiRequestSchemas = {
  'ai.agent.delegation.read': defineRoute({
    input: z.strictObject({ originSessionId: z.string().min(1), requestId: z.string().min(1) }),
    output: z.custom<AgentDelegationSnapshot>()
  }),
  'ai.agent.delegation.cancel': defineRoute({
    input: z.strictObject({ originSessionId: z.string().min(1), requestId: z.string().min(1) }),
    output: z.void()
  }),
  'ai.agent.delegation.respond': defineRoute({
    input: z.strictObject({
      originSessionId: z.string().min(1),
      requestId: z.string().min(1),
      approvalId: z.string().min(1),
      approved: z.boolean(),
      reason: z.string().optional(),
      updatedInput: z.record(z.string(), z.unknown()).optional()
    }),
    output: z.boolean()
  }),
  'ai.agent.session.predict_prompt': defineRoute({
    input: z.union([
      predictionRequest.extend({ modelId: UniqueModelIdSchema }),
      predictionRequest.extend({ localModelId: z.string().min(1) })
    ]),
    output: z.object({ supported: z.boolean(), text: z.string() })
  }),
  'ai.agent.session.abort_prediction': defineRoute({
    input: z.strictObject({ sessionId: z.string().min(1), requestId: z.uuid() }),
    output: z.void()
  }),
  'ai.agent.import.prepare': defineRoute({
    input: z.strictObject({}),
    output: agentImportSnapshotSchema.nullable()
  }),
  'ai.agent.import.status': defineRoute({
    input: z.strictObject({}),
    output: agentImportSnapshotSchema.nullable()
  }),
  'ai.agent.import.start': defineRoute({ input: z.strictObject({ id: z.uuid() }), output: agentImportSnapshotSchema }),
  'ai.agent.import.cancel': defineRoute({ input: z.strictObject({ id: z.uuid() }), output: z.void() }),
  'ai.projection.attach': defineRoute({
    input: z.strictObject({ target: projectionTargetSchema, subscriptionId: z.uuid() }),
    output: z.custom<MessageProjectionView | null>()
  }),
  'ai.projection.detach': defineRoute({
    input: z.strictObject({ target: projectionTargetSchema, subscriptionId: z.uuid() }),
    output: z.void()
  }),
  'ai.agent.child.message': defineRoute({
    input: z.strictObject({ sessionId: z.string(), contextId: z.string(), text: z.string().trim().min(1) }),
    output: z.void()
  }),
  'ai.claude_code.binary.status': defineRoute({ input: z.void(), output: z.custom<ClaudeCodeBinaryStatus>() }),
  'ai.claude_code.binary.ensure': defineRoute({ input: z.void(), output: z.custom<ClaudeCodeBinaryStatus>() }),
  'ai.claude_code.binary.retry': defineRoute({ input: z.void(), output: z.custom<ClaudeCodeBinaryStatus>() }),
  'ai.agent.attachment_selections.list': defineRoute({
    input: z.object({ sessionId: z.string() }),
    output: z.custom<AgentAttachmentSelection[]>()
  }),
  // ── One-shot model calls, grouped by output modality (AiService) ──
  'ai.text.generate': defineRoute({
    input: z.strictObject({
      // Optional request identity pairs this one-shot call with `ai.text.abort`.
      // Callers that do not need cancellation keep the existing wire shape.
      requestId: z.string().min(1).optional(),
      // With a requestId: also push each text delta to the caller as `ai.text.delta` while generating.
      streamDeltas: z.boolean().optional(),
      ...aiChatRequestShape,
      utilityTask: z.boolean().optional(),
      disableTools: z.boolean().optional(),
      reasoningEffort: ReasoningEffortOptionSchema.optional(),
      serviceTier: ServiceTierSelectionSchema.optional(),
      system: z.string().optional(),
      prompt: z.string().optional(),
      messages: z.array(z.custom<ModelMessage>()).optional()
    }),
    output: z.object({ text: z.string(), usage: z.custom<LanguageModelUsage>().optional() })
  }),
  'ai.profile_starters.generate': defineRoute({
    input: z.strictObject({
      ownerId: z.string().min(1),
      mode: ProfileStarterModeSchema,
      identityHash: z.string().min(1).max(64),
      system: z.string(),
      prompt: z.string()
    }),
    output: ProfileStartersSchema.nullable()
  }),
  'ai.text.abort': defineRoute({
    input: z.strictObject({ requestId: z.string().min(1) }),
    output: z.void()
  }),
  'ai.embedding.embed_many': defineRoute({
    input: z.strictObject({ ...aiRequestShape, values: z.array(z.string()) }),
    output: z.object({ embeddings: z.array(z.array(z.number())), usage: z.custom<EmbeddingModelUsage>().optional() })
  }),
  'ai.image.generate': defineRoute({
    // requestId pairs the request with `ai.image.abort` (the abort registry lives in AiService).
    input: z.strictObject({ requestId: z.string().min(1), payload: aiImagePayloadSchema }),
    output: aiImageOutputSchema
  }),
  'ai.image.abort': defineRoute({
    // Was a one-way `ipcOn`; per the migration guide a one-off becomes a `void` request.
    input: z.strictObject({ requestId: z.string().min(1) }),
    output: z.void()
  }),

  // ── Provider model catalog & reachability probe (AiService) ──
  'ai.provider.model.list': defineRoute({
    input: z.strictObject({
      providerId: z.string().optional(),
      assistantId: z.string().optional(),
      throwOnError: z.boolean().optional()
    }),
    // A listing, not a bare array: a provider whose "models" are its own files
    // (ComfyUI) holds some back, and the caller has to be able to say which.
    output: z.object({
      models: z.array(ModelSchema.partial()),
      skippedModels: z.array(z.string()).optional()
    })
  }),
  'ai.provider.model.check': defineRoute({
    input: z.strictObject({
      ...aiRequestShape,
      apiKeyOverride: z.string().optional(),
      timeout: z.number().optional()
    }),
    output: z.object({ latency: z.number() })
  }),

  // ── Streaming chat (AiStreamManager) ──
  // Requests are R→M; the produced chunk/done/error events ride the AiEventSchemas block below.
  'ai.pa.schedule.change': defineRoute({
    input: PlanChangeInputSchema,
    output: z.custom<PlanCardData>().nullable()
  }),
  'ai.personal_assistant.restore_session': defineRoute({
    input: ProjectQuerySchema,
    output: z.custom<PersonalAssistantBinding>()
  }),
  'ai.personal_assistant.projects.create': defineRoute({
    input: CreateManagedProjectSchema,
    output: z.custom<ProjectScope>()
  }),
  'ai.personal_assistant.workspace_file.select': defineRoute({
    input: z.strictObject({
      workspaceId: z.string().min(1),
      suggestion: z.strictObject({ path: AbsoluteFilePathSchema, expectedRevision: z.int().positive() }).optional()
    }),
    output: z.strictObject({ id: z.uuid(), filename: z.string().min(1) }).nullable()
  }),
  'ai.personal_assistant.submit': defineRoute({
    input: personalAssistantSubmitInputSchema,
    output: z.discriminatedUnion('mode', [
      z.strictObject({ mode: z.literal('accepted') }),
      slashCommandResultSchema.extend({ mode: z.literal('command') }),
      z.strictObject({
        mode: z.literal('blocked'),
        reason: z.enum([
          'paused',
          'agent-session-workspace',
          'binding-unavailable',
          'work-unavailable',
          'attachment-unavailable'
        ])
      })
    ])
  }),
  'ai.personal_assistant.approvals.list': defineRoute({
    input: CoordinatorQuerySchema.optional(),
    output: z.array(personalAssistantApprovalSchema)
  }),
  'ai.personal_assistant.approvals.respond': defineRoute({
    input: z.strictObject({
      approvalId: z.string().min(1),
      approved: z.boolean(),
      reason: z.string().optional(),
      updatedInput: AskUserQuestionResponseSchema.optional(),
      ...CoordinatorQuerySchema.shape
    }),
    output: z.custom<AiToolApprovalRespondResponse>()
  }),
  'ai.personal_assistant.worktree.summary': defineRoute({
    input: z.strictObject({
      workRef: z.string().min(1).max(256),
      ...CoordinatorQuerySchema.shape
    }),
    output: z.strictObject({
      branch: z.string().nullable(),
      baseRef: z.string().nullable(),
      headSha: z.string().nullable().optional(),
      files: z.array(
        z.strictObject({
          path: z.string(),
          previousPath: z.string().nullable().optional(),
          kind: z.enum(['added', 'untracked', 'deleted', 'modified', 'renamed', 'copied', 'type-changed']),
          additions: z.number().int().nonnegative(),
          deletions: z.number().int().nonnegative(),
          binary: z.boolean()
        })
      ),
      aheadCommits: z.number().int().nonnegative(),
      hasUncommitted: z.boolean()
    })
  }),
  'ai.personal_assistant.worktree.merge': defineRoute({
    input: z.strictObject({
      workRef: z.string().min(1).max(256),
      expectedHeadSha: z.string().min(1).max(128).optional(),
      ...CoordinatorQuerySchema.shape
    }),
    output: z.discriminatedUnion('status', [
      z.strictObject({ status: z.literal('merged'), sha: z.string() }),
      z.strictObject({ status: z.literal('up_to_date') }),
      z.strictObject({ status: z.literal('dirty_worktree') }),
      z.strictObject({ status: z.literal('dirty_target') }),
      z.strictObject({ status: z.literal('head_changed'), currentHeadSha: z.string() }),
      z.strictObject({
        status: z.literal('wrong_target_branch'),
        currentBranch: z.string().nullable(),
        expectedBranch: z.string().nullable()
      }),
      z.strictObject({ status: z.literal('untracked_collision'), collisionFiles: z.array(z.string()) }),
      z.strictObject({ status: z.literal('conflict'), conflictFiles: z.array(z.string()) })
    ])
  }),
  'ai.personal_assistant.worktree.create_pr': defineRoute({
    input: z.strictObject({
      workRef: z.string().min(1).max(256),
      expectedHeadSha: z.string().min(1).max(128).optional(),
      ...CoordinatorQuerySchema.shape
    }),
    output: z.discriminatedUnion('status', [
      z.strictObject({
        status: z.enum(['created', 'existing']),
        url: z.string().min(1),
        number: z.number().int().positive().optional()
      }),
      z.strictObject({ status: z.literal('dirty_worktree') }),
      z.strictObject({ status: z.literal('no_commits') }),
      z.strictObject({ status: z.literal('head_changed'), currentHeadSha: z.string() }),
      z.strictObject({ status: z.literal('fallback_needed'), reason: z.string().min(1) })
    ])
  }),
  'ai.personal_assistant.worktree.inspect_release': defineRoute({
    input: z.strictObject({
      workRef: z.string().min(1).max(256),
      ...CoordinatorQuerySchema.shape
    }),
    output: z.object({
      available: z.boolean(),
      inUse: z.boolean(),
      pluginId: z.string(),
      risks: z.array(WorkspaceEnvironmentReleaseRiskSchema),
      options: z.array(WorkspaceEnvironmentReleaseOptionSchema)
    })
  }),
  'ai.personal_assistant.worktree.release': defineRoute({
    input: z.strictObject({
      workRef: z.string().min(1).max(256),
      keepFiles: z.boolean(),
      force: z.boolean(),
      options: z.record(z.string(), z.boolean()),
      confirmedRisks: z.array(WorkspaceEnvironmentReleaseRiskSchema).optional(),
      ...CoordinatorQuerySchema.shape
    }),
    output: z.void()
  }),
  'ai.personal_assistant.event_subscriptions.unsubscribe': defineRoute({
    input: z.strictObject({
      subscriptionId: z.string().min(1).max(256)
    }),
    output: z.void()
  }),
  'ai.stream.open': defineRoute({
    // Variant union mirrors AiStreamOpenRequest. `userMessageParts` is opaque pass-through
    // (main persists it), so its items are `z.custom<CherryMessagePart>()`.
    input: z.intersection(
      z.object({
        topicId: z.string().min(1),
        mentionedModelIds: mentionedModelIdsSchema
      }),
      z.union([
        z.object({
          trigger: z.literal('submit-message'),
          parentAnchorId: z.string().optional(),
          userMessageParts: z.array(z.custom<CherryMessagePart>()),
          targetMode: z.enum(['active-path', 'reserved-branch']).optional(),
          retryMessageId: z.never().optional(),
          appendToLiveGroupMessageId: z.never().optional(),
          reasoningEffort: ReasoningEffortOptionSchema.optional(),
          serviceTier: ServiceTierSelectionSchema.optional(),
          fastMode: z.boolean().optional(),
          followUp: z.boolean().optional(),
          oneShot: z.boolean().optional(),
          resendUnsentMessageId: z.uuid().optional()
        }),
        z.object({
          ...aiStreamRegenerateShape,
          retryMessageId: z.string().min(1),
          appendToLiveGroupMessageId: z.never().optional()
        }),
        z.object({
          ...aiStreamRegenerateShape,
          retryMessageId: z.never().optional(),
          appendToLiveGroupMessageId: z.string().min(1)
        }),
        z.object({
          ...aiStreamRegenerateShape,
          retryMessageId: z.never().optional(),
          appendToLiveGroupMessageId: z.never().optional()
        })
      ])
    ),
    output: z.custom<AiStreamOpenResponse>()
  }),
  'ai.stream.attach': defineRoute({
    input: z.strictObject({ topicId: z.string().min(1) }),
    output: z.custom<AiStreamAttachResponse>()
  }),
  'ai.stream.detach': defineRoute({
    input: z.strictObject({ topicId: z.string().min(1) }),
    output: z.void()
  }),
  'ai.stream.abort': defineRoute({
    input: z.strictObject({ topicId: z.string().min(1) }),
    output: z.void()
  }),

  // ── Composer follow-up queue (main-process memory) ──
  'ai.followups.enqueue': defineRoute({
    input: z.strictObject({
      topicId: z.string().min(1),
      statusTopicId: z.string().min(1).optional(),
      draft: composerFollowupDraftSchema,
      payload: composerFollowupPayloadSchema,
      consumeEditId: z.uuid().optional()
    }),
    output: z.custom<ComposerFollowupQueueItem>()
  }),
  'ai.followups.remove': defineRoute({ input: composerFollowupItemInput, output: z.boolean() }),
  'ai.followups.reorder': defineRoute({
    input: z.strictObject({
      topicId: z.string().min(1),
      before: z.array(z.uuid()),
      after: z.array(z.uuid())
    }),
    output: z.boolean()
  }),
  'ai.followups.set_paused': defineRoute({
    input: z.strictObject({ topicId: z.string().min(1), paused: z.boolean() }),
    output: z.boolean()
  }),
  'ai.followups.send': defineRoute({ input: composerFollowupItemInput, output: z.boolean() }),
  'ai.followups.begin_edit': defineRoute({
    input: composerFollowupItemInput.extend({ outgoing: composerFollowupEditOutgoingSchema.optional() }),
    output: z.custom<ComposerFollowupQueueItem>().nullable()
  }),
  'ai.followups.release_edit': defineRoute({
    input: composerFollowupItemInput.extend({ consume: z.boolean().optional() }),
    output: z.boolean()
  }),

  // ── Tool calls: deferred results + approval decisions. Spans two owners
  // (AiStreamManager holds the live output, AiService applies the decision) —
  // the subtree groups by domain, not by service.
  'ai.tool.get_result': defineRoute({
    input: z.intersection(
      z.object({
        topicId: z.string().min(1),
        messageId: z.string().min(1),
        toolCallId: z.string().min(1),
        partId: z.string().min(1).optional()
      }),
      z.discriminatedUnion('purpose', [
        z.object({ purpose: z.literal('preview') }),
        z.object({ purpose: z.literal('text-range'), cursor: z.number().int().nonnegative().optional() }),
        z.object({ purpose: z.literal('full') })
      ])
    ) satisfies z.ZodType<AiToolResultRequest>,
    output: z.custom<AiToolResultResponse>()
  }),
  'ai.tool.respond_approval': defineRoute({
    // Mirrors AiToolApprovalRespondRequest (z.ZodType pins exact-shape drift here, not in a test).
    // strictObject for parity with the model-op routes — reject unknown keys rather than strip them.
    input: z.strictObject({
      approvalId: z.string().min(1),
      approved: z.boolean(),
      reason: z.string().optional(),
      updatedInput: z.record(z.string(), z.unknown()).optional(),
      topicId: z.string().optional(),
      anchorId: z.string().optional()
    }) satisfies z.ZodType<AiToolApprovalRespondRequest>,
    output: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), approved: z.literal(false).optional() }),
      z.object({ ok: z.literal(false), reason: z.enum(['undelivered', 'rejected']) })
    ]) satisfies z.ZodType<AiToolApprovalRespondResponse>
  }),

  // ── Agent session warm-connection lifecycle ──
  'ai.local_agents.select_session_model': defineRoute({
    input: z.strictObject({ sessionId: z.string().min(1), modelId: z.string().min(1) }),
    output: z.custom<LocalAgentSessionInfo>()
  }),
  'ai.local_agents.set_config_option': defineRoute({
    input: z.strictObject({
      sessionId: z.string().min(1),
      configId: z.string().min(1),
      value: z.union([z.string(), z.boolean()])
    }),
    output: z.custom<LocalAgentSessionInfo>()
  }),
  'ai.local_agents.set_thought_level': defineRoute({
    input: z.strictObject({
      sessionId: z.string().min(1),
      configId: z.string().min(1),
      value: z.string(),
      modelId: z.string().min(1).optional()
    }),
    output: z.custom<LocalAgentSessionInfo>()
  }),
  'ai.local_agents.session_info': defineRoute({
    input: z.object({ sessionId: z.string() }),
    output: z.custom<LocalAgentSessionView>()
  }),
  'ai.local_agents.set_session_interactive': defineRoute({
    input: z.strictObject({ sessionId: z.string().min(1), active: z.boolean() }),
    output: z.void()
  }),
  'ai.local_agents.detect': defineRoute({ input: z.object({}), output: z.custom<LocalAgentDetection[]>() }),
  'ai.local_agents.web_start': defineRoute({
    input: localAgentRequestConfigSchema,
    output: z.custom<ManagedToolStatusState>()
  }),
  'ai.local_agents.web_stop': defineRoute({
    input: z.object({ presetId: z.enum(LOCAL_AGENT_WEB_UI_IDS) }),
    output: z.void()
  }),
  'ai.local_agents.web_open': defineRoute({
    input: z.object({ presetId: z.enum(LOCAL_AGENT_WEB_UI_IDS) }),
    output: z.string()
  }),
  'ai.codebuddy_web.status': defineRoute({ input: z.void(), output: z.custom<CodeBuddyWebUiStatus>() }),
  'ai.codebuddy_web.start': defineRoute({
    input: localAgentRequestConfigSchema,
    output: z.custom<CodeBuddyWebUiStatus>()
  }),
  'ai.codebuddy_web.stop': defineRoute({ input: z.void(), output: z.void() }),
  'ai.local_agents.uninstall_components': defineRoute({
    input: z.object({ presetId: z.string().min(1), expectedPath: z.string().min(1) }),
    output: z.array(LocalAgentUninstallComponentSchema)
  }),
  'ai.local_agents.uninstall': defineRoute({
    input: z.object({
      presetId: z.string().min(1),
      expectedPath: z.string().min(1),
      expectedComponents: z.array(LocalAgentUninstallComponentSchema).min(1)
    }),
    output: LocalAgentUninstallResultSchema
  }),
  'ai.local_agents.version': defineRoute({
    input: z.object({ presetId: z.string().min(1), latest: z.boolean() }),
    output: z.object({
      current: z.string().optional(),
      latest: z.string().optional(),
      canUpgrade: z.boolean(),
      upgradeHint: z.string().optional()
    })
  }),
  'ai.local_agents.install': defineRoute({
    input: z.object({
      presetId: z.string().min(1),
      targetVersion: z.string().optional(),
      systemOnly: z.boolean().optional()
    }),
    output: LocalAgentInstallResultSchema
  }),
  'ai.local_agents.subscription_usage': defineRoute({
    input: z.strictObject({
      agentId: z.string().min(1),
      sessionId: z.string().min(1).optional(),
      force: z.boolean().optional()
    }),
    output: z.discriminatedUnion('status', [
      z.object({
        status: z.literal('available'),
        readAt: z.number(),
        balances: z
          .array(
            z.object({
              id: z.string(),
              label: z.string(),
              amount: z.number().nonnegative(),
              currency: z.string().regex(/^[A-Z]{3}$/)
            })
          )
          .optional(),
        windows: z.array(
          z.object({
            id: z.string(),
            label: z.string(),
            groupLabel: z.string().optional(),
            usedRatio: z.number().nonnegative(),
            durationMinutes: z.number().positive().optional(),
            resetsAt: z.number().optional()
          })
        )
      }),
      z.object({ status: z.literal('signed-out') }),
      z.object({ status: z.literal('unsupported') }),
      z.object({ status: z.literal('unavailable') })
    ]) satisfies z.ZodType<SubscriptionUsageResult>
  }),
  'ai.local_agents.read_account': defineRoute({
    input: localAgentRequestConfigSchema,
    output: z.discriminatedUnion('status', [
      z.object({
        status: z.literal('signed-in'),
        account: z
          .object({
            id: z.string().optional(),
            email: z.string().optional(),
            displayName: z.string().optional(),
            workspace: z.object({ id: z.string().optional(), name: z.string().optional() }).optional()
          })
          .optional()
      }),
      z.object({ status: z.enum(['signed-out', 'unknown', 'unsupported']) })
    ]) satisfies z.ZodType<RuntimeAccountResult>
  }),
  'ai.local_agents.authenticate': defineRoute({
    input: z.strictObject({
      requestId: z.uuid(),
      agentId: z.string().min(1).optional(),
      config: LocalAgentConfigurationSchema,
      methodId: z.string().min(1),
      secret: z.string().min(1).optional(),
      provider: z
        .string()
        .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)
        .optional()
    }),
    output: LocalAgentAccountSchema.optional()
  }),
  'ai.local_agents.cancel_auth': defineRoute({ input: z.strictObject({ requestId: z.uuid() }), output: z.void() }),
  'ai.local_agents.respond_auth_consent': defineRoute({
    input: z.strictObject({ requestId: z.uuid(), promptId: z.uuid(), decision: z.enum(['accept', 'decline']) }),
    output: z.void()
  }),
  'ai.local_agents.logout': defineRoute({
    input: localAgentRequestConfigSchema,
    output: z.void()
  }),
  'ai.local_agents.select_model': defineRoute({
    input: z.strictObject({
      agentId: z.string().min(1),
      nativeModel: z.string().min(1).optional(),
      sourceModelId: LocalAgentConfigurationSchema.shape.sourceModelId,
      sourceModelViaGateway: LocalAgentConfigurationSchema.shape.sourceModelViaGateway
    }),
    output: AgentEntitySchema
  }),
  'ai.local_agents.models': defineRoute({ input: localAgentRequestConfigSchema, output: LocalAgentModelCatalogSchema }),
  'ai.local_agents.open_terminal': defineRoute({
    input: localAgentRequestConfigSchema.extend({
      login: LocalAgentTerminalLoginSchema.optional(),
      directory: AbsoluteFilePathSchema.optional(),
      terminal: z.string().optional()
    }),
    output: z.object({ success: z.boolean(), message: z.string().optional() })
  }),
  'ai.local_agents.check': defineRoute({
    input: localAgentRequestConfigSchema,
    output: LocalAgentCheckResultSchema
  }),
  'ai.local_agents.update_settings': defineRoute({
    input: z.strictObject({
      agentId: z.string().min(1),
      name: UpdateAgentSchema.shape.name,
      settings: UpdateLocalAgentBindingSchema
    }),
    output: AgentEntitySchema
  }),
  'ai.agent.create': defineRoute({
    input: CreateAgentCommandSchema,
    output: AgentEntitySchema
  }),
  /** What a pending Agent or Assistant create or settings call would do, for its approval card. */
  'ai.agent.preview_config_change': defineRoute({
    input: z.strictObject({ approvalId: z.string().min(1) }),
    output: AgentConfigChangePreviewSchema
  }),
  'ai.agent.restore': defineRoute({
    input: z.object({ agentId: z.string(), launchSettings: LocalAgentLaunchSettingsSchema.optional() }),
    output: AgentEntitySchema
  }),
  'ai.agent.delete': defineRoute({
    input: z.strictObject({
      agentId: z.string().min(1),
      deleteSessions: z.boolean().default(false),
      permanent: z.boolean().optional()
    }),
    output: z.strictObject({ deleted: z.boolean(), deletedSessionIds: z.array(z.string()).optional() })
  }),
  'ai.agent.delete_permanently': defineRoute({
    input: z.strictObject({ agentId: z.string().min(1), deleteSessions: z.boolean() }),
    output: z.strictObject({ deleted: z.boolean(), deletedSessionIds: z.array(z.string()).optional() })
  }),
  'ai.agent.sessions.delete': defineRoute({
    input: z.strictObject({ agentId: z.string().min(1) }),
    output: z.strictObject({ deletedIds: z.array(z.string()) })
  }),
  'ai.agent.support_session.create': defineRoute({
    input: z.void(),
    output: z.strictObject({ sessionId: z.string().min(1) })
  }),
  'ai.agent.assistant_session.create': defineRoute({
    input: z.strictObject({ workspace: AgentSessionWorkspaceSourceSchema.optional() }),
    output: z.strictObject({ sessionId: z.string().min(1) })
  }),
  'ai.agent.skill_session.create': defineRoute({
    input: z.strictObject({ skillId: z.string().min(1) }),
    output: z.strictObject({ sessionId: z.string().min(1) })
  }),
  'ai.agent.session.commands': defineRoute({
    input: sessionRuntimeQuerySchema.extend({ refresh: z.boolean().optional() }),
    output: z.void()
  }),
  'ai.agent.session.fork': defineRoute({
    input: z.strictObject({
      sourceSessionId: z.uuid(),
      messageId: z.uuid(),
      operationId: z.uuid().optional(),
      targetEnvironment: AgentSessionForkTargetEnvironmentSchema.optional()
    }),
    output: z.strictObject({ sessionId: z.uuid() })
  }),
  'ai.agent.session.fork.cancel': defineRoute({
    input: z.strictObject({ operationId: z.uuid() }),
    output: z.boolean()
  }),
  'ai.agent.session.edit_target': defineRoute({
    input: z.strictObject({ sessionId: z.uuid(), messageId: z.uuid() }),
    output: z.strictObject({ messageId: z.uuid(), version: z.string(), parts: z.array(z.custom<CherryMessagePart>()) })
  }),
  'ai.agent.session.change_followups': defineRoute({
    input: z.strictObject({
      topicId: z.string().min(1),
      change: z.discriminatedUnion('type', [
        z.strictObject({
          type: z.literal('begin-edit'),
          inputId: z.uuid(),
          revision: z.int().nonnegative(),
          token: z.uuid()
        }),
        z.strictObject({ type: z.literal('cancel-edit'), inputId: z.uuid(), token: z.uuid() }),
        z.strictObject({
          type: z.literal('edit'),
          inputId: z.uuid(),
          revision: z.int().nonnegative(),
          token: z.uuid(),
          parts: z.array(z.custom<CherryMessagePart>())
        }),
        z.strictObject({ type: z.literal('reorder'), before: z.array(z.uuid()), after: z.array(z.uuid()) }),
        z.strictObject({ type: z.literal('withdraw'), inputId: z.uuid() }),
        z.strictObject({ type: z.literal('steer'), inputId: z.uuid() }),
        z.strictObject({ type: z.literal('resume') })
      ])
    }),
    output: z.boolean()
  }),
  'ai.agent.session.edit_resend': defineRoute({
    input: z.strictObject({
      sessionId: z.uuid(),
      target: z.strictObject({ messageId: z.uuid(), version: z.string().min(1) }),
      userMessageParts: z.array(z.custom<CherryMessagePart>()),
      reasoningEffort: ReasoningEffortOptionSchema.optional(),
      serviceTier: ServiceTierSelectionSchema.optional(),
      fastMode: z.boolean().optional()
    }),
    output: z.custom<AiStreamOpenResponse>()
  }),
  'ai.agent.session.delete': defineRoute({
    input: z.strictObject({
      sessionIds: z.array(z.string().min(1)).min(1).max(200),
      permanent: z.boolean().optional()
    }),
    output: z.strictObject({ deletedIds: z.array(z.string()) })
  }),
  'ai.agent.session.workspace.set': defineRoute({
    input: z.strictObject({ sessionId: z.string().min(1), workspace: AgentSessionWorkspaceSourceSchema }),
    output: AgentSessionEntitySchema
  }),
  'ai.agent.session.restore': defineRoute({
    input: z.strictObject({ sessionId: z.string().min(1) }),
    output: AgentSessionEntitySchema
  }),
  'ai.agent.session.reassign': defineRoute({
    input: z.strictObject({ sessionId: z.string().min(1), agentId: z.string().min(1) }),
    output: AgentSessionEntitySchema
  }),
  'ai.agent.session.delete_permanently': defineRoute({
    input: z.strictObject({ sessionIds: z.array(z.string().min(1)).min(1).max(200) }),
    output: z.strictObject({ deletedIds: z.array(z.string()) })
  }),
  'ai.agent.session.reuse_or_create': defineRoute({
    input: ReuseOrCreateAgentSessionSchema,
    output: z.custom<ReusableAgentSessionPlaceholdersResponse>()
  }),
  'ai.agent.workspace.register': defineRoute({
    input: RegisterAgentWorkspaceSchema,
    output: AgentWorkspaceEntitySchema
  }),
  'ai.agent.workspace.get_create_defaults': defineRoute({
    input: z.void(),
    output: AgentWorkspaceCreateDefaultsSchema
  }),
  'ai.agent.workspace.create_empty': defineRoute({
    input: CreateEmptyAgentWorkspaceSchema,
    output: AgentWorkspaceEntitySchema
  }),
  'ai.agent.workspace.delete': defineRoute({
    input: z.strictObject({ workspaceId: z.string().min(1) }),
    output: z.strictObject({ deletedIds: z.array(z.string()) })
  }),

  // ── Agent session runtime queries & commands ──
  'ai.agent.session.refresh_goal': defineRoute({
    input: z.strictObject({ sessionId: z.string().min(1) }),
    output: z.void()
  }),
  'ai.agent.session.run_slash_command': defineRoute({
    input: z.strictObject({
      sessionId: z.string().min(1),
      text: z.string().min(1),
      generation: z.string().min(1).optional(),
      commandName: z.string().min(1).optional(),
      contextId: z.string().min(1).optional()
    }),
    output: slashCommandResultSchema.extend({
      unrecognized: z.literal(true).optional(),
      submitAsMessage: z.literal(true).optional(),
      commandName: z.string().optional(),
      generation: z.string().optional()
    })
  }),
  'ai.agent.session.compact': defineRoute({
    input: z.strictObject({
      sessionId: z.string().min(1),
      generation: z.string().min(1),
      instructions: z.string().trim().min(1).optional()
    }),
    output: z.boolean()
  }),
  // Takes a fresh context-usage reading for a UI about to show it. Best-effort and throttled in main:
  // a session with no live connection keeps its last published value. The result arrives on the
  // session's shared-cache key, not here.
  'ai.agent.session.refresh_context_usage': defineRoute({
    input: sessionRuntimeQuerySchema,
    output: z.void()
  }),
  // Stops one background task, not the turn. False when the session has no live connection or its
  // runtime cannot stop tasks; the outcome itself arrives as a `task_notification`.
  'ai.agent.session.stop_background_task': defineRoute({
    input: z.strictObject({ sessionId: z.string().min(1), taskId: z.string().min(1) }),
    output: z.boolean()
  }),
  // Opens a path a session's tools reported. `path` may be relative to the session's workspace —
  // main owns that resolution, so the renderer never joins paths itself.
  'ai.agent.session.open_path': defineRoute({
    input: z.strictObject({ sessionId: z.string().min(1), path: z.string().min(1) }),
    output: z.void()
  }),

  // ── Agent scheduled-task commands (AgentJobsService is the sole command owner) ──
  // Mixed-effect mutations (schedule row + channel subscriptions + timer) belong on
  // IpcApi, not DataApi — the Job DataApi is GET-only (api-design-guidelines.md).
  'ai.agent.task.create': defineRoute({
    input: agentTaskFormSchema.extend({ agentId: z.string().min(1) }),
    // Commands return the authoritative committed read model so the caller
    // never has to re-read through DataApi to learn what was persisted.
    output: ScheduledTaskEntitySchema
  }),
  'ai.agent.task.update': defineRoute({
    input: agentTaskRefSchema.extend({ patch: agentTaskPatchSchema }),
    output: ScheduledTaskEntitySchema
  }),
  'ai.agent.task.pause': defineRoute({
    input: agentTaskRefSchema,
    output: ScheduledTaskEntitySchema
  }),
  'ai.agent.task.resume': defineRoute({
    input: agentTaskRefSchema,
    output: ScheduledTaskEntitySchema
  }),
  'ai.agent.task.delete': defineRoute({
    // deleteConversations also moves the task's related conversations to the Recycle Bin.
    input: agentTaskRefSchema.extend({ deleteConversations: z.boolean().optional() }),
    output: z.void()
  }),
  'ai.agent.task.run': defineRoute({
    // No caller reads the trigger result, so the route is void (see ipc-migration-guide.md).
    input: agentTaskRefSchema,
    output: z.void()
  }),
  'ai.temporary_topic.create': defineRoute({ input: CreateTopicSchema, output: TopicSchema }),
  'ai.temporary_topic.delete': defineRoute({ input: z.strictObject({ id: z.string().min(1) }), output: z.void() }),
  'ai.temporary_topic.persist': defineRoute({ input: z.strictObject({ id: z.string().min(1) }), output: z.void() })
}

/**
 * AI events (M→R, pure types — main is the TCB that builds them). High-frequency topic
 * streams: `AiStreamManager`'s per-(topic,window) `WebContentsListener` emits these via
 * directed `webContents.send` on the IpcApi event channel (class-B topic stream), keeping
 * its coalescing/liveness intact — it does not `broadcast`.
 */
export type AiEventSchemas = {
  'ai.personal_assistant.approvals.changed': undefined
  'ai.local_agents.auth_prompt': { requestId: string; url?: string; code?: string }
  'ai.local_agents.auth_consent': { requestId: string; promptId: string; prompt?: { url: string; message: string } }
  'ai.local_agents.notice': { sessionId: string; notice: LocalAgentNotice }
  'ai.local_agents.subscription_usage_updated': {
    agentId: string
    usage: SubscriptionUsageResult
  }
  'ai.local_agents.session_updated': LocalAgentSessionView & {
    sessionId: string
    restoreUnavailable?: boolean
  }
  'ai.agent.import.progress': AgentImportSnapshot
  'ai.projection.changed': { subscriptionId: string; update: ProjectionNotification }
  'ai.claude_code.binary.changed': ClaudeCodeBinaryStatus
  'ai.agent.attachment_selections.changed': { sessionId: string }
  'ai.stream.chunk': StreamChunkPayload
  'ai.stream.done': StreamDonePayload
  'ai.stream.error': StreamErrorPayload
  // Directed `send` to the caller of a streamed one-shot `ai.text.generate`, keyed by its requestId.
  'ai.text.delta': { requestId: string; delta: string }
  // Auto-rename push (broadcast): a background job renamed a topic / agent session; any
  // window showing it should invalidate its cache.
  'ai.topic.auto_renamed': { topicId: string }
  'ai.agent.session.auto_renamed': { sessionId: string }
  // Auto-rename failure (broadcastToType Main): a background naming job's summarization call
  // failed (e.g. the naming model returned an auth error). Delivered to the main window only
  // — the job has no origin window — which surfaces it as a toast so the failure isn't silent.
  'ai.topic.naming_failed': { message: string }
}
