import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server'
import QRCode from 'qrcode'
import * as z from 'zod'

import { application } from '@application'
import { agentChannelService as channelService } from '@data/services/AgentChannelService'
import { agentService } from '@data/services/AgentService'
import { loggerService } from '@logger'
import {
  CREATE_AGENT_TOOL_DESCRIPTION,
  CREATE_ASSISTANT_TOOL_DESCRIPTION,
  createAgentFromTool,
  createAssistantFromTool,
  toolOutput,
  updateAgentFromTool
} from '@main/ai/agents/agentConfigTool'
import {
  createAgentChannel,
  createAgentChannelAndWaitForQr,
  deleteAgentChannel,
  reconnectAgentChannel,
  reconnectAgentChannelWithQr,
  updateAgentChannel,
  updateAgentChannelAndWaitForQr
} from '@main/ai/channels'
import type { TasksServerExtension } from '@main/ai/mcp/extensions/tasks'
import {
  CreateAgentToolInputSchema,
  CreateAssistantToolInputSchema,
  SelfUpdateToolInputSchema
} from '@main/services/plugins/builtin/agentManagement/agentConfigToolSchemas'
import { managementMcp } from '@main/services/plugins/builtin/agentManagement/plugin'
import { onboardingMcp } from '@main/services/plugins/builtin/onboarding/plugin'
import {
  isBuiltinEnabled,
  isPluginToolEnabled,
  managementPlugin,
  onboardingPlugin
} from '@main/services/plugins/builtinAgentPlugins'
import { AgentConfigToolOutputSchema, AssistantCreateToolOutputSchema } from '@shared/ai/agentConfigToolOutput'
import {
  AGENT_CREATE_TOOL_NAME,
  ASSISTANT_CREATE_TOOL_NAME,
  CONFIG_TOOL_NAME,
  CONFIG_UPDATE_TOOL_NAME
} from '@shared/ai/builtinTools'
import { buildCherryBuiltinMcpToolName, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import { ChannelConfigSchema } from '@shared/data/types/channel'

import type { AutonomyToolsContext } from './cherryAutonomyTools'

const logger = loggerService.withContext('McpServer:AgentManagement')

/** Per-adapter-type config schema descriptions (for agent self-documentation). */
const CHANNEL_CONFIG_SCHEMAS: Record<string, { required: string[]; optional: string[]; description: string }> = {
  dingtalk: {
    required: ['client_id', 'client_secret', 'robot_code'],
    optional: ['allowed_chat_ids', 'allowed_user_ids', 'card_template_id'],
    description:
      'DingTalk internal app robot. Enable Stream mode. Chat IDs: dm:<senderStaffId> or group:<conversationId>. Both allowlists must match when configured. Optional AI card template uses msgContent and flowStatus fields.'
  },
  telegram: {
    required: ['bot_token'],
    optional: ['allowed_chat_ids'],
    description: 'Telegram Bot. Get bot_token from @BotFather.'
  },
  feishu: {
    required: ['app_id', 'app_secret', 'encrypt_key', 'verification_token', 'domain'],
    optional: ['allowed_chat_ids', 'mention_only'],
    description:
      'Feishu/Lark bot. Set auth_mode to "qr" to register interactively without config. For credential setup, provide all required fields and set domain to "feishu" or "lark".'
  },
  qq: {
    required: ['app_id', 'client_secret'],
    optional: ['allowed_chat_ids'],
    description: 'QQ official bot via QQ Open Platform.'
  },
  wechat: {
    required: ['token_path'],
    optional: ['allowed_chat_ids'],
    description:
      'WeChat via local WeChat desktop client bridge. Set auth_mode to "qr" to log in interactively without config. For an existing login, provide its token_path.'
  },
  discord: {
    required: ['bot_token'],
    optional: ['allowed_channel_ids'],
    description: [
      'Discord bot via WebSocket gateway.',
      'Setup steps:',
      '1. Go to https://discord.com/developers/applications and click "New Application".',
      '2. Go to the "Bot" tab, click "Reset Token" to generate a new token — this is your bot_token.',
      '3. Under "Privileged Gateway Intents", enable "MESSAGE CONTENT INTENT".',
      '4. Go to "OAuth2 > URL Generator", select scopes: "bot", and bot permissions: "Send Messages", "Read Message History", "View Channels".',
      '5. Copy the generated URL, open it in a browser to invite the bot to your server.',
      '6. allowed_channel_ids format: "channel:<channel_id>" for guild channels, "dm:<channel_id>" for DMs. Send /whoami in Discord to get the correct ID.'
    ].join(' ')
  },
  slack: {
    required: ['bot_token', 'app_token'],
    optional: ['allowed_channel_ids'],
    description: [
      'Slack bot via Socket Mode (WebSocket).',
      'Setup steps:',
      '1. Go to https://api.slack.com/apps and click "Create New App" > "From scratch".',
      '2. Go to "OAuth & Permissions", add Bot Token Scopes: "chat:write", "reactions:write", "channels:history", "groups:history", "im:history", "mpim:history", "users:read", "files:read".',
      '3. Click "Install to Workspace" and copy the "Bot User OAuth Token" (xoxb-...) — this is your bot_token.',
      '4. Go to "Socket Mode" and enable it. Generate an App-Level Token with scope "connections:write" — this is your app_token (xapp-...).',
      '5. Go to "Event Subscriptions", enable events, and subscribe to bot events: "message.channels", "message.groups", "message.im", "message.mpim", "app_mention".',
      '6. Invite the bot to channels by typing /invite @YourBotName in the desired Slack channel.',
      '7. allowed_channel_ids is optional — leave empty to allow all channels the bot is in.'
    ].join(' ')
  }
}

const managementActions = managementMcp.actions
const onboardingActions = onboardingMcp.actions
const ConfigInputSchema = z.object({
  action: z.enum([...managementActions, ...onboardingActions]).describe('The action to perform'),
  type: z
    .enum(Object.keys(CHANNEL_CONFIG_SCHEMAS) as [string, ...string[]])
    .optional()
    .describe("Channel adapter type (required for 'add_channel')"),
  name: z
    .string()
    .optional()
    .describe("For 'rename': the new agent display name. For 'add_channel': human-readable channel name."),
  channel_id: z.string().optional().describe("Channel ID (required for 'update_channel' and 'remove_channel')"),
  config: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "Adapter-specific configuration (required for credential-based 'add_channel', optional for QR authentication and 'update_channel')"
    ),
  auth_mode: z
    .enum(['credentials', 'qr'])
    .optional()
    .describe(
      'Authentication mode for add_channel. Use "qr" only with WeChat or Feishu for interactive setup; defaults to "credentials".'
    ),
  enabled: z
    .boolean()
    .optional()
    .describe('Enable or disable the channel (optional; defaults to true on add, unchanged when omitted on update)')
})
type ConfigInput = z.output<typeof ConfigInputSchema>

function configStatus(ctx: AutonomyToolsContext): CallToolResult {
  const agent = agentService.getAgent(ctx.agentId)
  if (!agent) throw new Error(`Agent not found: ${ctx.agentId}`)

  const channels = channelService.listChannels({ agentId: ctx.agentId })

  const adapterStatuses = application.get('ChannelManager').getAdapterStatuses(ctx.agentId)
  const statusMap = new Map(adapterStatuses.map((s) => [s.channelId, s.connected]))

  const channelSummary = channels.map((ch) => ({
    id: ch.id,
    type: ch.type,
    name: ch.name,
    enabled: ch.isActive,
    connected: statusMap.get(ch.id) ?? false
  }))

  const result = {
    agentId: agent.id,
    name: agent.name,
    model: agent.model,
    supported_channel_types: Object.entries(CHANNEL_CONFIG_SCHEMAS).map(([type, schema]) => ({
      type,
      description: schema.description,
      required_fields: schema.required,
      optional_fields: schema.optional
    })),
    channels: channelSummary
  }

  logger.info('Config status queried', { agentId: ctx.agentId })
  return {
    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
  }
}

async function configAddChannel(
  ctx: AutonomyToolsContext,
  args: ConfigInput,
  tasks?: TasksServerExtension,
  serverCtx?: ServerContext
): Promise<CallToolResult> {
  const { type, name, enabled, config: rawConfig } = args
  const authMode = args.auth_mode ?? 'credentials'

  if (!type) throw new Error("'type' is required for add_channel")
  if (!name) throw new Error("'name' is required for add_channel")

  const schema = CHANNEL_CONFIG_SCHEMAS[type]
  if (authMode === 'qr' && type !== 'wechat' && type !== 'feishu') {
    throw new Error(`QR authentication is not supported for ${type} channels`)
  }
  if (authMode === 'qr' && enabled === false) {
    throw new Error('QR authentication requires the channel to be enabled')
  }

  let cfg: Record<string, unknown> = rawConfig ?? {}
  if (authMode === 'qr' && type === 'wechat') {
    cfg = { ...rawConfig, token_path: '' }
  } else if (authMode === 'qr' && type === 'feishu') {
    const unverifiedChannels = channelService
      .listChannels({ agentId: ctx.agentId, type: 'feishu' })
      .filter((channel) => channel.type === 'feishu' && !(channel.config.app_id && channel.config.app_secret))

    if (unverifiedChannels.length > 1) {
      const channelIds = unverifiedChannels.map((channel) => channel.id).join(', ')
      throw new Error(
        `Multiple unverified Feishu channels already exist (${channelIds}). Use reconnect_channel with the intended channel_id instead of creating another channel.`
      )
    }

    const existingChannel = unverifiedChannels[0]
    cfg = {
      allowed_chat_ids: [],
      domain: 'feishu',
      ...existingChannel?.config,
      ...rawConfig,
      app_id: '',
      app_secret: '',
      encrypt_key: '',
      verification_token: ''
    }

    if (existingChannel) {
      const config = ChannelConfigSchema.parse({ type, ...cfg })
      const runUpdateQr = async () => {
        const { qrUrl } = await updateAgentChannelAndWaitForQr(
          existingChannel.id,
          ctx.agentId,
          { name, config, isActive: true },
          30_000
        )
        return await configReconnectChannel(ctx, existingChannel.id, qrUrl)
      }
      if (tasks && serverCtx) {
        return tasks.runAsTaskIfSupported(
          serverCtx,
          { pollIntervalMs: 1_500, ttlMs: 5 * 60_000, statusMessage: 'Waiting for channel QR code...' },
          runUpdateQr
        )
      }
      return await runUpdateQr()
    }
  }
  if (authMode === 'credentials') {
    for (const field of schema.required) {
      if (!cfg[field]) {
        throw new Error(`Missing required config field "${field}" for ${type} channel`)
      }
    }
  }

  const config = ChannelConfigSchema.parse({ type, ...cfg })
  const channelType = config.type

  // For channels that use QR-based setup (WeChat login, Feishu app registration),
  // connect is blocking (waits for QR scan), so run sync in background
  // and wait only for the QR URL to return it to the agent.
  if (authMode === 'qr') {
    const channelLabel = type === 'wechat' ? 'WeChat' : 'Feishu'
    const scanHint =
      type === 'wechat'
        ? 'scan with WeChat to log in'
        : 'scan with Feishu to create a bot app and obtain credentials automatically'

    const runQrAdd = async (): Promise<CallToolResult> => {
      try {
        const { channel: newChannel, qrUrl } = await createAgentChannelAndWaitForQr(
          {
            type: channelType,
            name,
            agentId: ctx.agentId,
            workspace: ctx.workspaceSource,
            config,
            isActive: enabled ?? true
          },
          30_000
        )
        const qrDataUrl = await QRCode.toDataURL(qrUrl, { width: 300, margin: 2 })
        // Extract base64 from data URI: "data:image/png;base64,..."
        const base64 = qrDataUrl.split(',')[1]

        logger.info(`${channelLabel} channel added, QR code generated`, {
          agentId: ctx.agentId,
          channelId: newChannel.id
        })
        return {
          content: [
            {
              type: 'text',
              text: `${channelLabel} channel created (ID: ${newChannel.id}). QR code generated — display it to the user so they can ${scanHint}.`
            },
            {
              type: 'image',
              data: base64,
              mimeType: 'image/png'
            }
          ]
        }
      } catch (err) {
        logger.warn(`Failed to get ${channelLabel} QR code`, {
          agentId: ctx.agentId,
          error: err instanceof Error ? err.message : String(err)
        })
        return {
          content: [
            {
              type: 'text',
              text: `Failed to set up ${channelLabel} channel: ${err instanceof Error ? err.message : String(err)}. The channel was not saved. Please try again.`
            }
          ],
          isError: true
        }
      }
    }
    if (tasks && serverCtx) {
      return tasks.runAsTaskIfSupported(
        serverCtx,
        { pollIntervalMs: 1_500, ttlMs: 5 * 60_000, statusMessage: `Waiting for ${channelLabel} QR code...` },
        runQrAdd
      )
    }
    return runQrAdd()
  }

  const newChannel = createAgentChannel({
    type: channelType,
    name,
    agentId: ctx.agentId,
    workspace: ctx.workspaceSource,
    config,
    isActive: enabled ?? true
  })

  logger.info('Channel added via config tool', { agentId: ctx.agentId, channelId: newChannel.id, type })
  return {
    content: [
      {
        type: 'text',
        text: `Channel added and activated:\n${JSON.stringify({ id: newChannel.id, type, name, enabled: newChannel.isActive }, null, 2)}`
      }
    ]
  }
}

/** Resolve a channel owned by this Agent; another Agent's channel reads as missing so existence never leaks. */
function getOwnedChannel(ctx: AutonomyToolsContext, channelId: string | undefined, action: string) {
  if (!channelId) throw new Error(`'channel_id' is required for ${action}`)
  const channel = channelService.getChannel(channelId)
  if (!channel || channel.agentId !== ctx.agentId) throw new Error(`Channel "${channelId}" not found`)
  return channel
}

function configUpdateChannel(ctx: AutonomyToolsContext, args: ConfigInput): CallToolResult {
  const existing = getOwnedChannel(ctx, args.channel_id, 'update_channel')

  const updates: Record<string, unknown> = {}
  if (args.name !== undefined) updates.name = args.name
  if (args.enabled !== undefined) updates.isActive = args.enabled
  if (args.config !== undefined) {
    updates.config = { ...existing.config, ...args.config }
  }

  updateAgentChannel(existing.id, updates)

  logger.info('Channel updated via config tool', { agentId: ctx.agentId, channelId: existing.id })
  return {
    content: [{ type: 'text', text: `Channel "${existing.id}" updated and reloaded.` }]
  }
}

async function configRemoveChannel(ctx: AutonomyToolsContext, args: ConfigInput): Promise<CallToolResult> {
  const channel = getOwnedChannel(ctx, args.channel_id, 'remove_channel')

  await deleteAgentChannel(channel.id)

  logger.info('Channel removed via config tool', { agentId: ctx.agentId, channelId: channel.id, type: channel.type })
  return {
    content: [{ type: 'text', text: `Channel "${channel.id}" (${channel.name}) removed.` }]
  }
}

async function configReconnectChannel(
  ctx: AutonomyToolsContext,
  channelId: string | undefined,
  preparedQrUrl?: string,
  tasks?: TasksServerExtension,
  serverCtx?: ServerContext
): Promise<CallToolResult> {
  const channel = getOwnedChannel(ctx, channelId, 'reconnect_channel')

  const needsQr =
    channel.type === 'wechat' || (channel.type === 'feishu' && !(channel.config.app_id && channel.config.app_secret))

  if (!needsQr) {
    await reconnectAgentChannel(channel.id)
    return {
      content: [{ type: 'text', text: `Channel "${channel.id}" reconnected.` }]
    }
  }

  const channelLabel = channel.type === 'wechat' ? 'WeChat' : 'Feishu'

  const runQrReconnect = async (): Promise<CallToolResult> => {
    try {
      const qrUrl = preparedQrUrl ?? (await reconnectAgentChannelWithQr(ctx.agentId, channel.id, 30_000))
      const qrDataUrl = await QRCode.toDataURL(qrUrl, { width: 300, margin: 2 })
      const base64 = qrDataUrl.split(',')[1]

      logger.info(`${channelLabel} channel reconnect QR generated`, { agentId: ctx.agentId, channelId: channel.id })
      return {
        content: [
          {
            type: 'text',
            text: `${channelLabel} channel "${channel.id}" needs re-authentication. Display this QR code for the user to scan.`
          },
          {
            type: 'image',
            data: base64,
            mimeType: 'image/png'
          }
        ]
      }
    } catch (err) {
      return {
        content: [
          {
            type: 'text',
            text: `Failed to generate QR for reconnect: ${err instanceof Error ? err.message : String(err)}`
          }
        ],
        isError: true
      }
    }
  }
  if (tasks && serverCtx && !preparedQrUrl) {
    return tasks.runAsTaskIfSupported(
      serverCtx,
      { pollIntervalMs: 1_500, ttlMs: 5 * 60_000, statusMessage: `Waiting for ${channelLabel} reconnect QR code...` },
      runQrReconnect
    )
  }
  return runQrReconnect()
}

function configRename(ctx: AutonomyToolsContext, args: ConfigInput): CallToolResult {
  const name = args.name?.trim()
  if (!name) throw new Error("'name' is required for rename")

  agentService.updateAgent(ctx.agentId, { name })

  logger.info('Agent renamed via config tool', { agentId: ctx.agentId, name })
  return {
    content: [{ type: 'text', text: `Agent renamed to "${name}".` }]
  }
}

function configSetBootstrap(ctx: AutonomyToolsContext, completed: boolean): CallToolResult {
  const updated = agentService.updateAgent(ctx.agentId, { configuration: { bootstrap_completed: completed } })
  if (!updated) throw new Error(`Agent not found: ${ctx.agentId}`)

  logger.info(completed ? 'Bootstrap marked as completed' : 'Bootstrap reset', { agentId: ctx.agentId })
  const text = completed
    ? 'Bootstrap is turned off for this agent. Stop onboarding now; future sessions will skip it unless the user asks to reset it.'
    : 'Bootstrap has been reset. The next session will run the onboarding flow.'
  return { content: [{ type: 'text', text }] }
}

function assertConfigMutationAuthorized(ctx: AutonomyToolsContext): void {
  const interaction = application.get('AgentSessionRuntimeService').getInteractionState(ctx.sessionId)
  if (interaction.currentTurn === 'headless') {
    throw new Error(
      'Headless channel or scheduled turns cannot mutate agent configuration. Ask the user to make this change in Cherry Studio.'
    )
  }
}

async function runConfig(
  ctx: AutonomyToolsContext,
  args: ConfigInput,
  tasks?: TasksServerExtension,
  serverCtx?: ServerContext
): Promise<CallToolResult> {
  const owner = onboardingActions.some((action) => action === args.action) ? onboardingPlugin : managementPlugin
  if (!isPluginToolEnabled(owner, CONFIG_TOOL_NAME)) throw new Error('Config action disabled in plugin settings')
  if (args.action !== 'status') assertConfigMutationAuthorized(ctx)
  switch (args.action) {
    case 'status':
      return configStatus(ctx)
    case 'rename':
      return configRename(ctx, args)
    case 'add_channel':
      return configAddChannel(ctx, args, tasks, serverCtx)
    case 'update_channel':
      return configUpdateChannel(ctx, args)
    case 'remove_channel':
      return configRemoveChannel(ctx, args)
    case 'reconnect_channel':
      return configReconnectChannel(ctx, args.channel_id, undefined, tasks, serverCtx)
    case 'complete_bootstrap':
      return configSetBootstrap(ctx, true)
    case 'reset_bootstrap':
      return configSetBootstrap(ctx, false)
  }
}

export function registerAgentManagement(
  server: McpServer,
  ctx: AutonomyToolsContext,
  tasks?: TasksServerExtension
): void {
  const management = isPluginToolEnabled(managementPlugin, CONFIG_TOOL_NAME)
  const onboarding = isPluginToolEnabled(onboardingPlugin, CONFIG_TOOL_NAME)
  if (
    (management || onboarding) &&
    !isAgentMcpToolDisabled(buildCherryBuiltinMcpToolName(CONFIG_TOOL_NAME), ctx.disabledTools ?? [])
  ) {
    const description = [
      management && 'Inspect agent status, rename the agent or manage channels.',
      management &&
        ctx.selfConfigEnabled &&
        isPluginToolEnabled(managementPlugin, CONFIG_UPDATE_TOOL_NAME) &&
        !isAgentMcpToolDisabled(buildCherryBuiltinMcpToolName(CONFIG_UPDATE_TOOL_NAME), ctx.disabledTools ?? []) &&
        `Use ${CONFIG_UPDATE_TOOL_NAME} for other settings.`,
      onboarding && 'Complete or reset optional agent onboarding.'
    ]
      .filter(Boolean)
      .join(' ')
    const schema = !management
      ? ConfigInputSchema.pick({ action: true }).extend({ action: z.enum(onboardingActions) })
      : onboarding
        ? ConfigInputSchema
        : ConfigInputSchema.extend({ action: z.enum(managementActions) })
    server.registerTool(
      CONFIG_TOOL_NAME,
      { title: 'View configuration', description, inputSchema: schema },
      (args, serverCtx) => runConfig(ctx, args, tasks, serverCtx)
    )
  }
  if (!isBuiltinEnabled(managementPlugin.id)) return
  if (ctx.selfConfigEnabled) {
    server.registerTool(
      CONFIG_UPDATE_TOOL_NAME,
      {
        title: 'Update configuration',
        description:
          'Change your own settings: avatar, description, instructions, model, permission mode, skills, knowledge bases, MCP servers, built-in tools, reply language. Pass only the fields to change.',
        inputSchema: SelfUpdateToolInputSchema,
        outputSchema: AgentConfigToolOutputSchema
      },
      (args) => {
        assertConfigMutationAuthorized(ctx)
        return toolOutput(updateAgentFromTool(ctx.agentId, args, { self: true }))
      }
    )
  }
  if (ctx.resourceCreateEnabled) {
    const fallbackModel = () => agentService.getAgent(ctx.agentId)?.model ?? undefined
    server.registerTool(
      AGENT_CREATE_TOOL_NAME,
      {
        title: 'Create agent',
        description: CREATE_AGENT_TOOL_DESCRIPTION,
        inputSchema: CreateAgentToolInputSchema,
        outputSchema: AgentConfigToolOutputSchema
      },
      async (args) => {
        assertConfigMutationAuthorized(ctx)
        return toolOutput(await createAgentFromTool(args, { fallbackModel: fallbackModel() }))
      }
    )
    server.registerTool(
      ASSISTANT_CREATE_TOOL_NAME,
      {
        title: 'Create assistant',
        description: CREATE_ASSISTANT_TOOL_DESCRIPTION,
        inputSchema: CreateAssistantToolInputSchema,
        outputSchema: AssistantCreateToolOutputSchema
      },
      (args) => {
        assertConfigMutationAuthorized(ctx)
        return toolOutput(createAssistantFromTool(args, { fallbackModel: fallbackModel() }))
      }
    )
  }
}
