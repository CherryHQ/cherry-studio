import * as z from 'zod'

import { opaqueId, timestamp, unicodeText } from '../values'
import { method, sessionTarget } from './primitives'
import {
  agentAvatarSchema,
  agentPermissionModeSchema,
  agentTypeSchema,
  controlApplicationSchema,
  localAgentProtocolSchema,
  modelDefaultKindSchema,
  modelSelectionSchema,
  modelSummarySchema,
  reasoningEffortOptionSchema,
  serviceTierSelectionSchema,
  sessionSchema
} from './resources'

export const AGENT_INSTRUCTIONS_MAX_BYTES = 16_384

const utf8Encoder = new TextEncoder()
const boundedInstructionsSchema = unicodeText
  .max(AGENT_INSTRUCTIONS_MAX_BYTES)
  .refine((value) => utf8Encoder.encode(value).length <= AGENT_INSTRUCTIONS_MAX_BYTES, {
    message: 'Instructions exceed 16 KiB UTF-8 limit'
  })

export const agentResourceRefSchema = z.looseObject({
  id: opaqueId,
  name: unicodeText.max(1024),
  enabled: z.boolean()
})

export const agentLocalRuntimeSummarySchema = z.looseObject({
  enabled: z.boolean(),
  protocol: localAgentProtocolSchema,
  presetId: opaqueId.optional(),
  presetName: unicodeText.max(256).optional(),
  supportsGatewayModels: z.boolean(),
  supportsSessionRestoreCheck: z.boolean().optional()
})

export const agentPermissionChoiceSchema = z.looseObject({
  mode: agentPermissionModeSchema.optional(),
  value: unicodeText.min(1).max(128),
  name: unicodeText.min(1).max(256),
  description: unicodeText.max(1024).optional(),
  requiresConfirmation: z.boolean().optional(),
  requiresReconnect: z.boolean().optional()
})

export const agentPermissionControlSchema = z.looseObject({
  status: z.enum(['available', 'connecting', 'unavailable']),
  currentMode: agentPermissionModeSchema.optional(),
  currentValue: unicodeText.min(1).max(128).optional(),
  application: controlApplicationSchema.optional(),
  options: z.array(agentPermissionChoiceSchema).max(32)
})

export const agentDetailSchema = z.looseObject({
  agentId: opaqueId,
  agentType: agentTypeSchema,
  name: unicodeText.max(4096),
  description: unicodeText.max(4096).optional(),
  emoji: unicodeText.trim().min(1).max(64).optional(),
  avatar: agentAvatarSchema.optional(),
  instructions: boundedInstructionsSchema.optional(),
  instructionsTruncated: z.boolean().optional(),
  model: modelSummarySchema.nullable(),
  modelDefaultKind: modelDefaultKindSchema,
  permission: agentPermissionControlSchema,
  reasoningEffort: reasoningEffortOptionSchema.optional(),
  serviceTier: serviceTierSelectionSchema.optional(),
  mcps: z.array(agentResourceRefSchema).max(200).optional(),
  skills: z.array(agentResourceRefSchema).max(200).optional(),
  knowledgeBases: z.array(agentResourceRefSchema).max(200).optional(),
  localRuntime: agentLocalRuntimeSummarySchema.optional(),
  updatedAt: timestamp
})

export const sessionCreateEffortSchema = z.strictObject({
  controlId: opaqueId.optional(),
  value: unicodeText.min(1).max(128),
  modelId: unicodeText.min(1).max(2048).optional()
})

export const controlMethods = {
  'agent.agents.get': method(
    z.strictObject({ agentId: opaqueId, sessionId: opaqueId.optional() }),
    z.looseObject({ agent: agentDetailSchema })
  ),
  'agent.agents.updateControls': method(
    z
      .strictObject({
        agentId: opaqueId,
        sessionId: opaqueId.optional(),
        model: modelSelectionSchema.nullable().optional(),
        permissionMode: agentPermissionModeSchema.optional(),
        confirmedFullAccess: z.boolean().optional(),
        reasoningEffort: reasoningEffortOptionSchema.optional(),
        reasoningValidationModel: modelSelectionSchema.optional(),
        serviceTier: serviceTierSelectionSchema.optional()
      })
      .refine(
        (input) =>
          input.model !== undefined ||
          input.permissionMode !== undefined ||
          input.reasoningEffort !== undefined ||
          input.serviceTier !== undefined,
        { message: 'At least one control field must be provided' }
      ),
    z.looseObject({ agent: agentDetailSchema })
  ),
  'agent.sessions.setModel': method(
    z.strictObject({ ...sessionTarget, model: modelSelectionSchema.nullable() }),
    z.looseObject({ session: sessionSchema })
  ),
  'agent.sessions.setEffort': method(
    z.strictObject({
      ...sessionTarget,
      controlId: opaqueId,
      value: unicodeText.min(1).max(128),
      modelId: unicodeText.min(1).max(2048).optional()
    }),
    z.looseObject({ session: sessionSchema })
  ),
  'agent.sessions.setConfigOption': method(
    z.strictObject({
      ...sessionTarget,
      configId: opaqueId,
      value: z.union([unicodeText.min(1).max(256), z.boolean()]),
      confirmedRisk: z.boolean().optional()
    }),
    z.looseObject({ session: sessionSchema })
  ),
  'agent.sessions.prepareControls': method(z.strictObject(sessionTarget), z.looseObject({ session: sessionSchema }))
}

export type ControlMethod = keyof typeof controlMethods
export type AgentResourceRef = z.infer<typeof agentResourceRefSchema>
export type AgentLocalRuntimeSummary = z.infer<typeof agentLocalRuntimeSummarySchema>
export type AgentPermissionChoice = z.infer<typeof agentPermissionChoiceSchema>
export type AgentPermissionControl = z.infer<typeof agentPermissionControlSchema>
export type AgentDetail = z.infer<typeof agentDetailSchema>
export type SessionCreateEffort = z.infer<typeof sessionCreateEffortSchema>
