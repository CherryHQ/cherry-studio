import * as z from 'zod'

import { decimal, digest, opaqueId, pageOf, pageParams, timestamp, unicodeText } from '../values'
import { attachmentSelectionSchema, attachmentDraftSubmissionSchema } from './attachmentDrafts'
import { attentionMethods } from './attention'
import { agentCheckpointDescriptorSchema, agentCheckpointPageSchema } from './checkpoints'
import { controlMethods, sessionCreateEffortSchema } from './controls'
import { followupMethods } from './followups'
import { commandMethod, method, sessionCommand, sessionTarget, subscriptionTarget } from './primitives'
import {
  agentAvatarSchema,
  agentCursorSchema,
  agentPermissionModeSchema,
  agentTypeSchema,
  commandReceiptSchema,
  interactionSchema,
  interactionResponseSchema,
  workspaceSelectionSchema,
  messageListItemSchema,
  modelDefaultKindSchema,
  modelOptionSchema,
  modelSelectionSchema,
  modelSummarySchema,
  partSchema,
  sessionSchema,
  type AgentAvatar
} from './resources'
import { sessionManagementMethods } from './sessionManagement'
import { taskMethods } from './tasks'
import {
  uploadMetadataSchema,
  uploadReferenceSchema,
  uploadReferencesSchema,
  uploadStateSchema,
  uploadResumeSchema,
  uploadCompleteSchema
} from './uploads'

export { agentAvatarSchema }
export type { AgentAvatar }

export const agentMethods = {
  ...taskMethods,
  ...controlMethods,
  ...sessionManagementMethods,
  ...attentionMethods,
  ...followupMethods,
  'agent.agents.list': method(
    z.strictObject(pageParams),
    pageOf(
      z.looseObject({
        agentId: opaqueId,
        name: unicodeText.max(4096),
        emoji: unicodeText.trim().min(1).max(64).optional(),
        avatar: agentAvatarSchema.optional(),
        model: modelSummarySchema.nullable().optional(),
        agentType: agentTypeSchema.optional(),
        presetId: opaqueId.optional(),
        modelDefaultKind: modelDefaultKindSchema.optional(),
        permissionMode: agentPermissionModeSchema.optional()
      })
    )
  ),
  'agent.avatars.read': method(
    z.strictObject({ digest }),
    z.looseObject({
      digest,
      mediaType: z.enum(['image/webp', 'image/png']),
      dataBase64: z.string().min(1).max(60_000),
      byteLength: z.number().int().positive().max(45_000)
    })
  ),
  'agent.models.list': method(
    z.strictObject({ agentId: opaqueId, search: unicodeText.max(256).optional(), ...pageParams }),
    pageOf(modelOptionSchema)
  ),
  'agent.workspaces.list': method(
    z.strictObject({ agentId: opaqueId, ...pageParams }),
    pageOf(z.looseObject({ workspaceId: opaqueId, name: unicodeText.max(4096) })).extend({
      systemWorkspace: z.boolean().optional()
    })
  ),
  'agent.sessions.list': method(
    z.strictObject({
      agentId: opaqueId.optional(),
      workspaceId: opaqueId.optional(),
      taskId: opaqueId.optional(),
      search: unicodeText.max(256).optional(),
      inTrash: z.boolean().optional(),
      ...pageParams
    }),
    pageOf(sessionSchema)
  ),
  'agent.sessions.get': method(z.strictObject(sessionTarget), z.looseObject({ session: sessionSchema })),
  'agent.sessions.create': commandMethod(
    z.union([
      z.strictObject({
        commandId: opaqueId,
        agentId: opaqueId,
        workspace: workspaceSelectionSchema,
        model: modelSelectionSchema.optional(),
        title: unicodeText.max(4096).optional(),
        effort: sessionCreateEffortSchema.optional()
      }),
      z.strictObject({
        commandId: opaqueId,
        agentId: opaqueId,
        workspaceId: opaqueId,
        model: modelSelectionSchema.optional(),
        title: unicodeText.max(4096).optional(),
        effort: sessionCreateEffortSchema.optional()
      })
    ])
  ),
  'agent.messages.list': method(
    z.strictObject({
      ...sessionTarget,
      historyRevision: decimal,
      partsMode: z.literal('paged').optional(),
      ...pageParams
    }),
    pageOf(messageListItemSchema).extend({ userTurnCount: z.number().int().nonnegative().optional() })
  ),
  'agent.parts.list': method(
    z.strictObject({ ...sessionTarget, messageId: opaqueId, messageRevision: decimal, ...pageParams }),
    pageOf(partSchema)
  ),
  'agent.content.read': method(
    z.strictObject({
      ...sessionTarget,
      contentId: opaqueId,
      revision: decimal,
      offset: decimal,
      maxBytes: z.number().int().min(1).max(24_576)
    }),
    z.looseObject({
      contentId: opaqueId,
      revision: decimal,
      offset: decimal,
      dataBase64: z.string().max(32_768),
      nextOffset: decimal,
      eof: z.boolean(),
      sha256: digest
    })
  ),
  'agent.attachments.present': method(attachmentSelectionSchema, z.strictObject({ accepted: z.boolean() })),
  'agent.uploads.prepare': method(uploadMetadataSchema, uploadStateSchema),
  'agent.uploads.get': method(uploadReferenceSchema, uploadStateSchema),
  'agent.uploads.resume': method(uploadResumeSchema, uploadStateSchema),
  'agent.uploads.complete': method(uploadCompleteSchema, uploadStateSchema),
  'agent.uploads.cancel': method(uploadReferenceSchema, z.looseObject({ cancelled: z.literal(true) })),
  'agent.messages.send': commandMethod(
    z
      .strictObject({
        ...sessionCommand,
        text: unicodeText.max(32_768),
        expectedIdleRevision: decimal,
        attachments: uploadReferencesSchema.optional(),
        selectionId: opaqueId.optional(),
        attachmentDraft: attachmentDraftSubmissionSchema.optional()
      })
      .refine(
        (input) => Boolean(input.text.trim()) || Boolean(input.attachments?.length) || Boolean(input.attachmentDraft)
      )
      .refine((input) => !(input.attachments && input.attachmentDraft))
  ),
  'agent.executions.cancel': commandMethod(z.strictObject({ ...sessionCommand, expectedExecutionId: opaqueId })),
  'agent.interactions.list': method(z.strictObject({ ...sessionTarget, ...pageParams }), pageOf(interactionSchema)),
  'agent.interactions.get': method(
    z.strictObject({ ...sessionTarget, interactionId: opaqueId }),
    z.looseObject({ interaction: interactionSchema })
  ),
  'agent.interactions.respond': commandMethod(
    z.union([
      z.strictObject({
        ...sessionCommand,
        interactionId: opaqueId,
        expectedRevision: decimal,
        expectedExecutionId: opaqueId,
        inputDigest: digest,
        response: interactionResponseSchema
      }),
      z.strictObject({
        ...sessionCommand,
        interactionId: opaqueId,
        expectedRevision: decimal,
        expectedExecutionId: opaqueId,
        inputDigest: digest,
        decision: z.enum(['approve', 'deny'])
      })
    ])
  ),
  'agent.commands.get': method(z.strictObject({ commandId: opaqueId }), commandReceiptSchema),
  'agent.sessions.subscribe': method(
    z.strictObject({ ...sessionTarget, cursor: agentCursorSchema.optional() }),
    z.union([
      z.looseObject({
        ...subscriptionTarget,
        mode: z.literal('replay'),
        fromCursor: agentCursorSchema,
        highWatermark: agentCursorSchema,
        leaseExpiresAt: timestamp
      }),
      z.looseObject({
        ...subscriptionTarget,
        mode: z.literal('checkpoint'),
        reason: z.string(),
        checkpoint: agentCheckpointDescriptorSchema
      })
    ])
  ),
  'agent.checkpoints.read': method(
    z.strictObject({ ...subscriptionTarget, checkpointId: opaqueId, pageCursor: opaqueId.optional() }),
    agentCheckpointPageSchema
  ),
  'agent.subscriptions.activate': method(
    z.strictObject({ ...subscriptionTarget, appliedCursor: agentCursorSchema }),
    z.looseObject({ ...subscriptionTarget, status: z.literal('active') })
  ),
  'agent.subscriptions.ack': method(
    z.strictObject({ ...subscriptionTarget, cursor: agentCursorSchema }),
    z.looseObject({ acknowledged: agentCursorSchema })
  ),
  'agent.subscriptions.close': method(z.strictObject(subscriptionTarget), z.looseObject({ closed: z.literal(true) }))
}
export type AgentMethod = keyof typeof agentMethods
export type AgentParams<M extends AgentMethod> = z.infer<(typeof agentMethods)[M]['params']>
export type AgentResult<M extends AgentMethod> = z.infer<(typeof agentMethods)[M]['result']>
export type AgentMutation = {
  [M in AgentMethod]: (typeof agentMethods)[M] extends { kind: 'command' } ? M : never
}[AgentMethod]
