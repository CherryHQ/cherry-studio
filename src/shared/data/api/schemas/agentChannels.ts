import * as z from 'zod'

import {
  DingTalkChannelConfigSchema,
  MatrixChannelConfigSchema,
  MatrixRoomIdSchema,
  normalizeMatrixHomeserverUrl,
  WeComChannelConfigSchema
} from '@shared/data/types/channel'

import { AgentPermissionModeSchema } from './agents'
import { AgentSessionWorkspaceSourceSchema } from './agentWorkspaces'

export const AgentChannelTypeSchema = z.enum([
  'telegram',
  'feishu',
  'qq',
  'wechat',
  'wecom',
  'dingtalk',
  'discord',
  'slack',
  'matrix'
])
export type AgentChannelType = z.infer<typeof AgentChannelTypeSchema>

export const TelegramAgentChannelConfigSchema = z.strictObject({
  bot_token: z.string(),
  allowed_chat_ids: z.array(z.string()).optional()
})

export const FeishuDomainSchema = z.enum(['feishu', 'lark'])
export const FeishuAgentChannelConfigSchema = z.strictObject({
  app_id: z.string(),
  app_secret: z.string(),
  encrypt_key: z.string(),
  verification_token: z.string(),
  allowed_chat_ids: z.array(z.string()).optional(),
  domain: FeishuDomainSchema,
  mention_only: z.boolean().optional()
})

export const QQAgentChannelConfigSchema = z.strictObject({
  app_id: z.string(),
  client_secret: z.string(),
  allowed_chat_ids: z.array(z.string()).optional(),
  mention_only: z.boolean().optional()
})

export const WeChatAgentChannelConfigSchema = z.strictObject({
  token_path: z.string(),
  allowed_chat_ids: z.array(z.string()).optional()
})

export const WeComAgentChannelConfigSchema = WeComChannelConfigSchema.omit({ type: true })

export const DingTalkAgentChannelConfigSchema = DingTalkChannelConfigSchema.omit({ type: true })

export const DiscordAgentChannelConfigSchema = z.strictObject({
  bot_token: z.string(),
  allowed_channel_ids: z.array(z.string()).optional()
})

export const SlackAgentChannelConfigSchema = z.strictObject({
  bot_token: z.string(),
  app_token: z.string(),
  allowed_channel_ids: z.array(z.string()).optional()
})

export const MatrixAgentChannelConfigSchema = MatrixChannelConfigSchema.omit({ type: true })

export const AgentChannelConfigSchemasByType = {
  telegram: TelegramAgentChannelConfigSchema,
  feishu: FeishuAgentChannelConfigSchema,
  qq: QQAgentChannelConfigSchema,
  wechat: WeChatAgentChannelConfigSchema,
  wecom: WeComAgentChannelConfigSchema,
  dingtalk: DingTalkAgentChannelConfigSchema,
  discord: DiscordAgentChannelConfigSchema,
  slack: SlackAgentChannelConfigSchema,
  matrix: MatrixAgentChannelConfigSchema
} as const satisfies Record<AgentChannelType, z.ZodType<Record<string, unknown>>>

export const ActiveAgentChannelConfigSchemasByType = {
  telegram: TelegramAgentChannelConfigSchema.extend({ bot_token: z.string().min(1) }),
  feishu: FeishuAgentChannelConfigSchema,
  qq: QQAgentChannelConfigSchema.extend({
    app_id: z.string().min(1),
    client_secret: z.string().min(1)
  }),
  wechat: WeChatAgentChannelConfigSchema,
  wecom: WeComAgentChannelConfigSchema.extend({ bot_id: z.string().trim().min(1), secret: z.string().min(1) }),
  dingtalk: DingTalkAgentChannelConfigSchema.extend({
    client_id: z.string().trim().min(1),
    client_secret: z.string().min(1),
    robot_code: z.string().trim().min(1)
  }),
  discord: DiscordAgentChannelConfigSchema.extend({ bot_token: z.string().min(1) }),
  slack: SlackAgentChannelConfigSchema.extend({
    bot_token: z.string().min(1),
    app_token: z.string().min(1)
  }),
  matrix: MatrixAgentChannelConfigSchema.extend({
    homeserver_url: z
      .string()
      .trim()
      .refine((value) => normalizeMatrixHomeserverUrl(value) !== null),
    user_id: z.string().trim().min(1),
    room_id: MatrixRoomIdSchema
  })
} as const satisfies Record<AgentChannelType, z.ZodType<Record<string, unknown>>>

export type TelegramAgentChannelConfig = z.infer<typeof TelegramAgentChannelConfigSchema>
export type FeishuAgentChannelConfig = z.infer<typeof FeishuAgentChannelConfigSchema>
export type QQAgentChannelConfig = z.infer<typeof QQAgentChannelConfigSchema>
export type WeChatAgentChannelConfig = z.infer<typeof WeChatAgentChannelConfigSchema>
export type WeComAgentChannelConfig = z.infer<typeof WeComAgentChannelConfigSchema>
export type DingTalkAgentChannelConfig = z.infer<typeof DingTalkAgentChannelConfigSchema>
export type DiscordAgentChannelConfig = z.infer<typeof DiscordAgentChannelConfigSchema>
export type SlackAgentChannelConfig = z.infer<typeof SlackAgentChannelConfigSchema>
export type AgentChannelConfig =
  | TelegramAgentChannelConfig
  | FeishuAgentChannelConfig
  | QQAgentChannelConfig
  | WeChatAgentChannelConfig
  | WeComAgentChannelConfig
  | DingTalkAgentChannelConfig
  | DiscordAgentChannelConfig
  | SlackAgentChannelConfig
  | z.infer<typeof MatrixAgentChannelConfigSchema>

const AgentChannelBaseFields = {
  id: z.string(),
  name: z.string(),
  agentId: z.string().nullable().optional(),
  sessionId: z.string().nullable().optional(),
  workspace: AgentSessionWorkspaceSourceSchema,
  isActive: z.boolean(),
  activeChatIds: z.array(z.string()).optional(),
  permissionMode: AgentPermissionModeSchema.nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string()
} as const

const MutableAgentChannelFields = {
  name: z.string(),
  agentId: z.string().nullable().optional(),
  workspace: AgentSessionWorkspaceSourceSchema,
  isActive: z.boolean(),
  activeChatIds: z.array(z.string()).optional(),
  permissionMode: AgentPermissionModeSchema.nullable().optional()
} as const

function createAgentChannelEntitySchema<
  TType extends AgentChannelType,
  TConfig extends z.ZodType<Record<string, unknown>>
>(type: TType, configSchema: TConfig) {
  return z.strictObject({
    ...AgentChannelBaseFields,
    type: z.literal(type),
    config: configSchema
  })
}

function createAgentChannelMutationSchema<
  TType extends AgentChannelType,
  TConfig extends z.ZodType<Record<string, unknown>>
>(type: TType, configSchema: TConfig) {
  return z.strictObject({
    type: z.literal(type),
    ...MutableAgentChannelFields,
    config: configSchema
  })
}

export const TelegramAgentChannelEntitySchema = createAgentChannelEntitySchema(
  'telegram',
  TelegramAgentChannelConfigSchema
)
export const FeishuAgentChannelEntitySchema = createAgentChannelEntitySchema('feishu', FeishuAgentChannelConfigSchema)
export const QQAgentChannelEntitySchema = createAgentChannelEntitySchema('qq', QQAgentChannelConfigSchema)
export const WeChatAgentChannelEntitySchema = createAgentChannelEntitySchema('wechat', WeChatAgentChannelConfigSchema)
export const WeComAgentChannelEntitySchema = createAgentChannelEntitySchema('wecom', WeComAgentChannelConfigSchema)
export const DingTalkAgentChannelEntitySchema = createAgentChannelEntitySchema(
  'dingtalk',
  DingTalkAgentChannelConfigSchema
)
export const DiscordAgentChannelEntitySchema = createAgentChannelEntitySchema(
  'discord',
  DiscordAgentChannelConfigSchema
)
export const SlackAgentChannelEntitySchema = createAgentChannelEntitySchema('slack', SlackAgentChannelConfigSchema)

export const MatrixAgentChannelEntitySchema = createAgentChannelEntitySchema('matrix', MatrixAgentChannelConfigSchema)

export const AgentChannelEntitySchema = z.discriminatedUnion('type', [
  TelegramAgentChannelEntitySchema,
  FeishuAgentChannelEntitySchema,
  QQAgentChannelEntitySchema,
  WeChatAgentChannelEntitySchema,
  WeComAgentChannelEntitySchema,
  DingTalkAgentChannelEntitySchema,
  DiscordAgentChannelEntitySchema,
  SlackAgentChannelEntitySchema,
  MatrixAgentChannelEntitySchema
])
export type AgentChannelEntity = z.infer<typeof AgentChannelEntitySchema>

export const TelegramCreateAgentChannelSchema = createAgentChannelMutationSchema(
  'telegram',
  TelegramAgentChannelConfigSchema
)
export const FeishuCreateAgentChannelSchema = createAgentChannelMutationSchema('feishu', FeishuAgentChannelConfigSchema)
export const QQCreateAgentChannelSchema = createAgentChannelMutationSchema('qq', QQAgentChannelConfigSchema)
export const WeChatCreateAgentChannelSchema = createAgentChannelMutationSchema('wechat', WeChatAgentChannelConfigSchema)
export const WeComCreateAgentChannelSchema = createAgentChannelMutationSchema('wecom', WeComAgentChannelConfigSchema)
export const DingTalkCreateAgentChannelSchema = createAgentChannelMutationSchema(
  'dingtalk',
  DingTalkAgentChannelConfigSchema
)
export const DiscordCreateAgentChannelSchema = createAgentChannelMutationSchema(
  'discord',
  DiscordAgentChannelConfigSchema
)
export const SlackCreateAgentChannelSchema = createAgentChannelMutationSchema('slack', SlackAgentChannelConfigSchema)

export const MatrixCreateAgentChannelSchema = createAgentChannelMutationSchema('matrix', MatrixAgentChannelConfigSchema)

export const CreateAgentChannelSchema = z.discriminatedUnion('type', [
  TelegramCreateAgentChannelSchema,
  FeishuCreateAgentChannelSchema,
  QQCreateAgentChannelSchema,
  WeChatCreateAgentChannelSchema,
  WeComCreateAgentChannelSchema,
  DingTalkCreateAgentChannelSchema,
  DiscordCreateAgentChannelSchema,
  SlackCreateAgentChannelSchema,
  MatrixCreateAgentChannelSchema
])
export type CreateAgentChannelDto = z.infer<typeof CreateAgentChannelSchema>

const draftOmit = { agentId: true, workspace: true, activeChatIds: true } as const

/**
 * A channel created together with its Agent (`ai.agent.create`): bound to the new Agent
 * in the system workspace, so the draft carries neither.
 */
export const AgentChannelDraftSchema = z.discriminatedUnion('type', [
  TelegramCreateAgentChannelSchema.omit(draftOmit),
  FeishuCreateAgentChannelSchema.omit(draftOmit),
  QQCreateAgentChannelSchema.omit(draftOmit),
  WeChatCreateAgentChannelSchema.omit(draftOmit),
  WeComCreateAgentChannelSchema.omit(draftOmit),
  DingTalkCreateAgentChannelSchema.omit(draftOmit),
  DiscordCreateAgentChannelSchema.omit(draftOmit),
  SlackCreateAgentChannelSchema.omit(draftOmit),
  MatrixCreateAgentChannelSchema.omit(draftOmit)
])
export type AgentChannelDraft = z.infer<typeof AgentChannelDraftSchema>

/** WeChat always logs in by QR code; Feishu registers by QR code until it has app credentials. */
export function isQrLoginChannel(channel: { type: AgentChannelType; config: Record<string, unknown> }): boolean {
  if (channel.type === 'wechat') return true
  return channel.type === 'feishu' && !(channel.config.app_id && channel.config.app_secret)
}

export const UpdateAgentChannelSchema = z
  .strictObject({
    configPatch: z.record(z.string(), z.unknown()).optional(),
    name: z.string().optional(),
    agentId: z.string().nullable().optional(),
    workspace: AgentSessionWorkspaceSourceSchema.optional(),
    config: z
      .union([
        TelegramAgentChannelConfigSchema,
        FeishuAgentChannelConfigSchema,
        QQAgentChannelConfigSchema,
        WeChatAgentChannelConfigSchema,
        WeComAgentChannelConfigSchema,
        DingTalkAgentChannelConfigSchema,
        DiscordAgentChannelConfigSchema,
        SlackAgentChannelConfigSchema,
        MatrixAgentChannelConfigSchema
      ])
      .optional(),
    isActive: z.boolean().optional(),
    activeChatIds: z.array(z.string()).optional(),
    permissionMode: AgentPermissionModeSchema.nullable().optional()
  })
  .refine((updates) => updates.config === undefined || updates.configPatch === undefined, {
    message: 'Use either config or configPatch, not both'
  })
export type UpdateAgentChannelDto = z.infer<typeof UpdateAgentChannelSchema>

export const AgentChannelListQuerySchema = z.strictObject({
  agentId: z.string().optional(),
  type: AgentChannelTypeSchema.optional()
})
export type AgentChannelListQuery = z.infer<typeof AgentChannelListQuerySchema>

export type AgentChannelSchemas = {
  '/agent-channels': {
    GET: {
      query?: AgentChannelListQuery
      response: AgentChannelEntity[]
    }
  }

  '/agent-channels/:channelId': {
    GET: {
      params: { channelId: string }
      response: AgentChannelEntity
    }
  }
}
