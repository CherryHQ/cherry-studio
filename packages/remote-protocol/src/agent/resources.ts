import * as z from 'zod'

import { remoteFailureSchema } from '../errors'
import { executionFailureSchema } from '../failure'
import { decimal, digest, opaqueId, timestamp, unicodeText } from '../values'
import { followupSummarySchema } from './followups'
import { commandReceiptSchema, type CommandReceipt } from './primitives'

export { commandReceiptSchema }
export type { CommandReceipt }

export const agentAuthorizationSchema = z.looseObject({ domain: z.literal('agent'), grantId: opaqueId })
export const agentCursorSchema = z.strictObject({ sessionId: opaqueId, streamEpoch: opaqueId, seq: decimal })
export const agentAvatarSchema = z.looseObject({
  mediaType: z.enum(['image/webp', 'image/png']),
  lightDigest: digest,
  darkDigest: digest.optional()
})
export type AgentAvatar = z.infer<typeof agentAvatarSchema>

export const agentTypeSchema = z.enum(['claude-code', 'pi-durable', 'local'])
export const agentPermissionModeSchema = z.enum(['default', 'acceptEdits', 'bypassPermissions', 'plan', 'auto'])
export const reasoningEffortOptionSchema = z.enum([
  'default',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'auto'
])
export const serviceTierSelectionSchema = z.enum(['standard', 'auto', 'fast', 'flex'])
export const localAgentProtocolSchema = z.enum(['acp', 'claude', 'codex', 'cursor'])
export const modelSourceSchema = z.enum(['cherry', 'local-native'])
export const modelDefaultKindSchema = z.enum(['explicit', 'native-default', 'unconfigured'])
export const modelCapabilitySchema = z.enum([
  'function-call',
  'reasoning',
  'image-recognition',
  'image-generation',
  'audio-recognition',
  'audio-generation',
  'embedding',
  'rerank',
  'audio-transcript',
  'video-recognition',
  'video-generation',
  'structured-output',
  'file-input',
  'code-execution',
  'file-search',
  'computer-use'
])
export const localModelSelectionStatusSchema = z.enum([
  'selectable',
  'current-only',
  'empty',
  'unsupported',
  'sign-in-required'
])
export const controlApplicationSchema = z.enum(['session', 'next-turn', 'reconnect'])
export const modelEffortOptionItemSchema = z.looseObject({
  value: unicodeText.min(1).max(128),
  name: unicodeText.min(1).max(256),
  description: unicodeText.max(1024).optional()
})
export const modelEffortMetadataSchema = z.looseObject({
  controlId: opaqueId.optional(),
  options: z.array(modelEffortOptionItemSchema).max(32),
  defaultValue: unicodeText.min(1).max(128).optional()
})
export const modelServiceTierMetadataSchema = z.looseObject({
  default: serviceTierSelectionSchema,
  options: z.array(serviceTierSelectionSchema).min(1).max(8)
})
export const contentRefSchema = z.strictObject({
  contentId: opaqueId,
  revision: decimal,
  byteLength: decimal,
  mediaType: z.string().min(1).max(128),
  sha256: digest
})

/** Public model identity; no provider configuration or credentials. */
export const modelSelectionSchema = z.strictObject({ modelId: unicodeText.min(1).max(2048), providerId: opaqueId })
export const modelSummarySchema = z.looseObject({
  ...modelSelectionSchema.shape,
  name: unicodeText.min(1).max(2048),
  source: modelSourceSchema.optional(),
  iconModelId: unicodeText.min(1).max(2048).optional(),
  providerIconHint: unicodeText.min(1).max(256).optional()
})

export const modelOptionSchema = modelSummarySchema.extend({
  providerName: unicodeText.min(1).max(4096),
  effort: modelEffortMetadataSchema.optional(),
  serviceTier: modelServiceTierMetadataSchema.optional(),
  capabilities: z.array(modelCapabilitySchema).max(32).optional()
})

export const sessionEffortControlSchema = z.looseObject({
  controlId: opaqueId,
  currentValue: unicodeText.min(1).max(128),
  application: z.enum(['session', 'next-turn']),
  modelId: unicodeText.min(1).max(2048).optional(),
  options: z.array(modelEffortOptionItemSchema).max(32)
})

export const sessionConfigChoiceSchema = z.looseObject({
  value: unicodeText.min(1).max(128),
  name: unicodeText.min(1).max(256),
  description: unicodeText.max(512).optional(),
  group: unicodeText.min(1).max(128).optional(),
  groupName: unicodeText.min(1).max(256).optional(),
  permissionMode: agentPermissionModeSchema.optional(),
  requiresConfirmation: z.boolean().optional()
})

const sessionConfigOptionBase = {
  configId: opaqueId,
  name: unicodeText.min(1).max(256),
  description: unicodeText.max(512).optional(),
  category: unicodeText.max(128).optional(),
  role: z.enum(['mode', 'reasoning', 'security']).optional(),
  application: controlApplicationSchema.optional(),
  liveOnly: z.boolean().optional()
}

export const sessionConfigOptionSchema = z.discriminatedUnion('type', [
  z.looseObject({
    ...sessionConfigOptionBase,
    type: z.literal('boolean'),
    currentValue: z.boolean(),
    confirmationValue: z.boolean().optional()
  }),
  z.looseObject({
    ...sessionConfigOptionBase,
    type: z.literal('select'),
    currentValue: unicodeText.min(1).max(128),
    options: z.array(sessionConfigChoiceSchema).max(32)
  })
])

export const sessionControlsSchema = z.looseObject({
  model: modelSummarySchema.nullable().optional(),
  modelOverride: z.boolean().optional(),
  modelSelection: localModelSelectionStatusSchema.optional(),
  permissionMode: agentPermissionModeSchema.optional(),
  reasoningEffort: reasoningEffortOptionSchema.optional(),
  serviceTier: serviceTierSelectionSchema.optional(),
  localState: z.enum(['connected', 'connecting', 'idle', 'unavailable']).optional(),
  effort: sessionEffortControlSchema.optional(),
  configOptions: z.array(sessionConfigOptionSchema).max(16).optional(),
  configOptionsTruncated: z.boolean().optional()
})

export const sessionSchema = z.looseObject({
  sessionId: opaqueId,
  agentId: opaqueId,
  workspaceId: opaqueId,
  workspaceKind: z.enum(['registered', 'system']).optional(),
  title: unicodeText.max(4096),
  updatedAt: timestamp,
  historyRevision: decimal,
  activeExecutionId: opaqueId.optional(),
  idleRevision: decimal.optional(),
  controls: sessionControlsSchema.optional(),
  pinned: z.boolean().optional(),
  completedAt: timestamp.nullable().optional(),
  linkedSource: z.enum(['scheduled', 'channel']).optional(),
  lastActivityAt: timestamp.optional(),
  deletedAt: timestamp.optional(),
  pendingInteractionCount: z.number().int().nonnegative().optional(),
  followups: followupSummarySchema.optional()
})
export const executionSchema = z
  .looseObject({
    executionId: opaqueId,
    status: z.enum(['running', 'awaiting-approval', 'finalizing', 'completed', 'cancelled', 'failed', 'interrupted']),
    commandId: opaqueId.optional(),
    messageId: opaqueId.optional(),
    error: remoteFailureSchema.optional(),
    failure: executionFailureSchema.optional(),
    persistenceFailure: executionFailureSchema.optional(),
    history: z.strictObject({ historyRevision: decimal, messageRevision: decimal }).optional(),
    durable: z.boolean()
  })
  .superRefine((value, ctx) => {
    const terminal = ['completed', 'cancelled', 'failed', 'interrupted'].includes(value.status)
    if ((value.status === 'failed') !== Boolean(value.failure))
      ctx.addIssue({ code: 'custom', message: 'Failed executions require a failure; other outcomes cannot carry one' })
    if (
      terminal &&
      (!value.messageId ||
        (value.durable ? !value.history || !!value.persistenceFailure : !value.persistenceFailure || !!value.history))
    )
      ctx.addIssue({ code: 'custom', message: 'Terminal executions require a message and a persistence outcome' })
    if (!terminal && (value.durable || value.history || value.persistenceFailure))
      ctx.addIssue({ code: 'custom', message: 'Running executions cannot claim terminal persistence' })
  })
// Bounded materialized message statistics, not the host's per-request ledger.
const usageCount = z.number().nonnegative()
export const messageUsageSchema = z.looseObject({
  inputTokens: usageCount.optional(),
  outputTokens: usageCount.optional(),
  totalTokens: usageCount.optional(),
  noCacheTokens: usageCount.optional(),
  cacheReadTokens: usageCount.optional(),
  cacheWriteTokens: usageCount.optional(),
  reasoningTokens: usageCount.optional(),
  durationMs: usageCount.optional(),
  toolDurationMs: usageCount.optional(),
  approvalDurationMs: usageCount.optional(),
  requestCount: z.number().int().nonnegative().optional(),
  hasUnpricedRecords: z.boolean().optional(),
  costs: z
    .array(
      z.looseObject({
        currency: z.string().regex(/^[A-Z]{3}$/),
        amount: usageCount,
        providerReportedRequestCount: z.number().int().nonnegative(),
        computedRequestCount: z.number().int().nonnegative()
      })
    )
    .max(32)
    .optional()
})
export type AgentMessageUsage = z.infer<typeof messageUsageSchema>

const messageMetadataSchema = z
  .looseObject({
    messageId: opaqueId,
    revision: decimal,
    role: z.enum(['user', 'assistant', 'system']),
    status: z.enum(['pending', 'success', 'error', 'paused']),
    usage: messageUsageSchema.optional(),
    model: modelSummarySchema.optional(),
    failure: executionFailureSchema.optional()
  })
  .superRefine((value, ctx) => {
    if ((value.status === 'error') !== Boolean(value.failure))
      ctx.addIssue({ code: 'custom', message: 'Error messages require a failure; other outcomes cannot carry one' })
  })
export const messageSchema = messageMetadataSchema.safeExtend({ partIds: z.array(opaqueId).max(4096) })
export const messageSummarySchema = messageMetadataSchema.safeExtend({
  partsMode: z.literal('paged'),
  partIds: z.never().optional()
})
export const messageListItemSchema = z.union([
  messageSchema.safeExtend({ partsMode: z.never().optional() }),
  messageSummarySchema
])
const partBase = {
  partId: opaqueId,
  revision: decimal,
  executionId: opaqueId.optional(),
  toolCallId: opaqueId.optional()
}
const content = z.union([z.strictObject({ text: unicodeText.max(65_536) }), z.strictObject({ ref: contentRefSchema })])
export const partSchema = z.discriminatedUnion('kind', [
  z.looseObject({ ...partBase, kind: z.literal('text'), content, state: z.enum(['streaming', 'completed']) }),
  z.looseObject({ ...partBase, kind: z.literal('reasoning'), content, state: z.enum(['streaming', 'completed']) }),
  z.looseObject({
    ...partBase,
    kind: z.literal('tool-input'),
    toolName: opaqueId,
    content,
    state: z.enum(['streaming', 'completed'])
  }),
  z.looseObject({
    ...partBase,
    kind: z.literal('tool-output'),
    toolName: opaqueId,
    content,
    state: z.enum(['completed', 'failed'])
  }),
  z.looseObject({ ...partBase, kind: z.literal('file'), name: unicodeText.max(1024), ref: contentRefSchema }),
  z.looseObject({ ...partBase, kind: z.literal('data'), name: opaqueId, content })
])
export const workspaceSelectionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('registered'), id: opaqueId }),
  z.strictObject({ kind: z.literal('system') })
])
export const questionInputSchema = z
  .looseObject({
    questions: z
      .array(
        z.looseObject({
          question: unicodeText.min(1).max(4096),
          header: unicodeText.max(256).optional(),
          options: z
            .array(
              z.looseObject({ label: unicodeText.min(1).max(4096), description: unicodeText.max(4096).optional() })
            )
            .max(16),
          multiSelect: z.boolean().optional()
        })
      )
      .min(1)
      .max(4)
  })
  .refine(
    ({ questions }) => new Set(questions.map((q) => q.question)).size === questions.length,
    'Question keys must be unique'
  )
export const interactionActionLabelKeySchema = z.enum([
  'allow',
  'allow_once',
  'allow_session',
  'allow_always',
  'allow_always_target',
  'allow_always_host',
  'deny',
  'deny_always',
  'deny_always_host',
  'cancel',
  'submit',
  'discuss',
  'skip-interview',
  'accept',
  'decline'
])

export const interactionNoticeSchema = z.looseObject({
  tone: z.enum(['info', 'warning', 'danger']),
  text: unicodeText,
  actionId: unicodeText.optional()
})

const blockLabel = { title: unicodeText.optional() }
export const interactionBlockSchema = z.discriminatedUnion('kind', [
  z.looseObject({ ...blockLabel, kind: z.literal('text'), text: unicodeText }),
  z.looseObject({ ...blockLabel, kind: z.literal('markdown'), text: unicodeText }),
  z.looseObject({ ...blockLabel, kind: z.literal('code'), text: unicodeText, language: unicodeText.optional() }),
  z.looseObject({ ...blockLabel, kind: z.literal('json'), value: z.json() }),
  z.looseObject({
    ...blockLabel,
    kind: z.literal('kv'),
    entries: z.array(z.looseObject({ label: unicodeText, value: unicodeText }))
  })
])

const fieldBase = {
  id: unicodeText,
  label: unicodeText,
  description: unicodeText.optional(),
  required: z.boolean().optional()
}
const numericField = {
  ...fieldBase,
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  defaultValue: z.number().optional()
}
export const interactionFieldSchema = z.discriminatedUnion('kind', [
  z.looseObject({
    ...fieldBase,
    kind: z.literal('text'),
    collapsible: z.boolean().optional(),
    multiline: z.boolean().optional(),
    minLength: z.number().int().nonnegative().optional(),
    maxLength: z.number().int().nonnegative().optional(),
    pattern: unicodeText.optional(),
    format: z.enum(['email', 'uri', 'date', 'date-time']).optional(),
    defaultValue: unicodeText.optional()
  }),
  z.looseObject({ ...numericField, kind: z.literal('number') }),
  z.looseObject({ ...numericField, kind: z.literal('integer'), defaultValue: z.number().int().optional() }),
  z.looseObject({ ...fieldBase, kind: z.literal('boolean'), defaultValue: z.boolean().optional() }),
  z.looseObject({
    ...fieldBase,
    kind: z.literal('select'),
    multiple: z.boolean(),
    options: z.array(z.looseObject({ value: unicodeText, label: unicodeText, description: unicodeText.optional() })),
    customText: z.looseObject({ mode: z.enum(['fallback', 'note']) }).optional(),
    minItems: z.number().int().nonnegative().optional(),
    maxItems: z.number().int().nonnegative().optional(),
    defaultValue: z.union([unicodeText, z.array(unicodeText)]).optional()
  })
])
export const interactionFieldValueSchema = z.union([
  unicodeText,
  z.number(),
  z.boolean(),
  z.array(unicodeText),
  z.strictObject({ selected: z.array(unicodeText), text: unicodeText.optional() })
])

export const interactionActionSchema = z.looseObject({
  id: unicodeText.min(1),
  label: unicodeText,
  labelKey: interactionActionLabelKeySchema.optional(),
  labelParams: z.record(z.string(), unicodeText).optional(),
  description: unicodeText.optional(),
  tone: z.enum(['primary', 'secondary', 'destructive']),
  submitMode: z.enum(['always', 'validate-required']),
  isDismiss: z.boolean().optional()
})
export const interactionFormSchema = z.looseObject({
  version: z.literal(1),
  formType: opaqueId,
  title: unicodeText,
  subtitle: unicodeText.optional(),
  presentation: z.enum(['sheet', 'stepper']).optional(),
  steps: z
    .array(z.looseObject({ id: unicodeText, title: unicodeText.optional(), fieldIds: z.array(unicodeText) }))
    .optional(),
  notices: z.array(interactionNoticeSchema).optional(),
  blocks: z.array(interactionBlockSchema).optional(),
  fields: z.array(interactionFieldSchema).optional(),
  actions: z.array(interactionActionSchema).min(1),
  dismissActionId: unicodeText.min(1).optional()
})

export const interactionResponseSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('approve') }),
  z.strictObject({ kind: z.literal('deny'), reason: unicodeText.min(1).max(4096).optional() }),
  z.strictObject({
    kind: z.literal('answer'),
    answers: z
      .record(unicodeText.min(1).max(4096), unicodeText.min(1).max(8192))
      .refine((answers) => Object.keys(answers).length > 0 && Object.keys(answers).length <= 4)
  }),
  z.strictObject({
    kind: z.literal('submit'),
    actionId: interactionActionSchema.shape.id,
    values: z.record(unicodeText, interactionFieldValueSchema).optional()
  })
])
export type AgentWorkspaceSelection = z.infer<typeof workspaceSelectionSchema>
export type AgentInteractionResponse = z.infer<typeof interactionResponseSchema>

export const interactionSummarySchema = z.looseObject({
  interactionId: opaqueId,
  revision: decimal,
  executionId: opaqueId,
  toolCallId: opaqueId,
  status: z.enum(['pending', 'approved', 'denied', 'expired']),
  summary: unicodeText.max(2048),
  kind: z.enum(['decision', 'question']).optional(),
  toolName: unicodeText.max(1024).optional(),
  hasForm: z.boolean().optional(),
  inputDigest: digest,
  expiresAt: timestamp.optional()
})
export const interactionSchema = interactionSummarySchema.extend({
  input: content,
  form: z.union([interactionFormSchema, z.strictObject({ ref: contentRefSchema })]).optional()
})
export type AgentAuthorization = z.infer<typeof agentAuthorizationSchema>
export type AgentCursor = z.infer<typeof agentCursorSchema>
export type AgentSession = z.infer<typeof sessionSchema>
export type AgentMessage = z.infer<typeof messageSchema>
export type AgentMessageSummary = z.infer<typeof messageSummarySchema>
export type AgentMessageListItem = z.infer<typeof messageListItemSchema>
export type AgentPart = z.infer<typeof partSchema>
export type AgentExecution = z.infer<typeof executionSchema>
export type AgentInteraction = z.infer<typeof interactionSchema>
export type AgentInteractionSummary = z.infer<typeof interactionSummarySchema>
export type InteractionActionLabelKey = z.infer<typeof interactionActionLabelKeySchema>
export type InteractionAction = z.infer<typeof interactionActionSchema>
export type InteractionBlock = z.infer<typeof interactionBlockSchema>
export type InteractionField = z.infer<typeof interactionFieldSchema>
export type InteractionFieldValue = z.infer<typeof interactionFieldValueSchema>
export type InteractionForm = z.infer<typeof interactionFormSchema>
export type InteractionNotice = z.infer<typeof interactionNoticeSchema>
export type ContentRef = z.infer<typeof contentRefSchema>
export type RemoteAgentType = z.infer<typeof agentTypeSchema>
export type RemoteAgentPermissionMode = z.infer<typeof agentPermissionModeSchema>
export type RemoteReasoningEffortOption = z.infer<typeof reasoningEffortOptionSchema>
export type RemoteServiceTierSelection = z.infer<typeof serviceTierSelectionSchema>
export type RemoteLocalAgentProtocol = z.infer<typeof localAgentProtocolSchema>
export type RemoteModelSource = z.infer<typeof modelSourceSchema>
export type RemoteModelDefaultKind = z.infer<typeof modelDefaultKindSchema>
export type RemoteModelCapability = z.infer<typeof modelCapabilitySchema>
export type RemoteLocalModelSelectionStatus = z.infer<typeof localModelSelectionStatusSchema>
export type RemoteModelSummary = z.infer<typeof modelSummarySchema>
export type RemoteModelOption = z.infer<typeof modelOptionSchema>
export type RemoteSessionEffortControl = z.infer<typeof sessionEffortControlSchema>
export type RemoteSessionConfigChoice = z.infer<typeof sessionConfigChoiceSchema>
export type RemoteSessionConfigOption = z.infer<typeof sessionConfigOptionSchema>
export type RemoteSessionControls = z.infer<typeof sessionControlsSchema>
