import type { CallToolResult, McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'

import { application } from '@application'
import { agentChannelService as channelService } from '@data/services/AgentChannelService'
import { loggerService } from '@logger'
import { isActivePaInitialization } from '@main/ai/agents/paScheduleObservation'
import { type ChannelAdapter, resolveWorkspaceFile, sanitizeChannelOutput } from '@main/ai/channels'
import { PA_OBSERVATION_BLOCK_REASON } from '@main/ai/toolApproval/readonlyEventPolicy'
import { NOTIFY_TOOL_NAME } from '@shared/ai/builtinTools'

import type { AutonomyToolsContext } from './cherryAutonomyTools'

const logger = loggerService.withContext('McpServer:Notifications')

const NOTIFY_DESCRIPTION =
  'Send a message or workspace file to configured IM recipients. Omit channel_id to reach all; files need file_path.'

// ponytail: no root union — some providers (xAI) reject union root schemas; the handler
// enforces "message or file_path" on the trimmed values anyway.
const NotifyInputSchema = z.object({
  message: z
    .string()
    .optional()
    .describe('The notification message to send to the user. Optional if file_path is provided.'),
  file_path: z
    .string()
    .optional()
    .describe(
      'A workspace file to deliver. Provide this, message, or both. Use a relative path or an absolute path inside the session workspace.'
    ),
  channel_id: z
    .string()
    .optional()
    .describe('Optional explicit destination channel. Omit to deliver to all configured recipients for this turn.')
})
type NotifyInput = z.output<typeof NotifyInputSchema>

export function getNotifyChannelAccess(
  ctx: AutonomyToolsContext,
  channelId: string,
  adapters?: readonly { channelId: string; connected: boolean }[]
): 'allowed' | 'not-owned' | 'not-granted' {
  const channel = channelService.getChannel(channelId)
  if (!channel || channel.agentId !== ctx.agentId) return 'not-owned'
  if (ctx.trustedNotifyChannels.some((trustedChannel) => trustedChannel.id === channelId)) return 'allowed'
  // A dropped adapter stays registered for reconnection, so require a live connection here —
  // otherwise this fallback authorizes an offline channel the turn was never granted.
  return ctx.allowAnyOwnedNotifyChannel &&
    (adapters ?? application.get('ChannelManager').getAgentAdapters(ctx.agentId)).some(
      (adapter) => adapter.channelId === channelId && adapter.connected
    )
    ? 'allowed'
    : 'not-granted'
}

async function sendNotification(ctx: AutonomyToolsContext, args: NotifyInput): Promise<CallToolResult> {
  if (isActivePaInitialization(ctx.sessionId)) throw new Error(PA_OBSERVATION_BLOCK_REASON)
  const message = args.message?.trim()
  const filePath = args.file_path?.trim()
  if (!message && !filePath) {
    throw new Error("Provide 'message', 'file_path', or both for notify")
  }

  const explicitChannelId = args.channel_id?.trim()
  if (args.channel_id !== undefined && !explicitChannelId) {
    throw new Error("'channel_id' must not be empty")
  }
  const targetChannelIds = explicitChannelId
    ? [explicitChannelId]
    : ctx.trustedNotifyChannels.map((channel) => channel.id)
  const targetChannelIdSet = new Set(targetChannelIds)
  const allAgentAdapters = application.get('ChannelManager').getAgentAdapters(ctx.agentId)
  for (const channelId of targetChannelIdSet) {
    if (getNotifyChannelAccess(ctx, channelId, allAgentAdapters) !== 'allowed') {
      throw new Error(`Channel "${channelId}" is not a configured notification recipient for this turn`)
    }
  }

  const adapters = allAgentAdapters.filter((adapter) => targetChannelIdSet.has(adapter.channelId))
  const availableChannelIds = new Set(adapters.map((adapter) => adapter.channelId))
  const unavailableChannelIds = [...targetChannelIdSet].filter((channelId) => !availableChannelIds.has(channelId))
  if (unavailableChannelIds.length > 0) {
    const recipients = unavailableChannelIds.join(', ')
    throw new Error(
      unavailableChannelIds.length === 1
        ? `Configured notification recipient is unavailable: ${recipients}.`
        : `Configured notification recipients are unavailable: ${recipients}.`
    )
  }

  // Resolve the file once after recipient validation so a bad path fails before dispatch.
  const file = filePath ? await resolveWorkspaceFile(ctx.workspacePath, filePath) : undefined
  const sanitizedMessage = message ? sanitizeChannelOutput(message).text : undefined

  let messagesSent = 0
  let filesSent = 0
  const errors: string[] = []

  const recordError = (adapter: ChannelAdapter, chatId: string, what: string, err: unknown) => {
    const errMsg = err instanceof Error ? err.message : String(err)
    errors.push(`${adapter.channelId}/${chatId} (${what}): ${errMsg}`)
    // Log the raw error, not just its message, so the SDK's cause chain and any
    // attached `response` payload survive to the logs for diagnosis.
    logger.warn(`Failed to send ${what} via notify`, {
      agentId: ctx.agentId,
      channelId: adapter.channelId,
      chatId,
      error: err
    })
  }

  for (const adapter of adapters) {
    for (const chatId of adapter.notifyChatIds) {
      // Message and file are independent — one failing must not skip the other.
      if (sanitizedMessage) {
        try {
          await adapter.sendMessage(chatId, sanitizedMessage)
          messagesSent++
        } catch (err) {
          recordError(adapter, chatId, 'message', err)
        }
      }
      if (file) {
        try {
          await adapter.sendFile(chatId, file)
          filesSent++
        } catch (err) {
          recordError(adapter, chatId, 'file', err)
        }
      }
    }
  }

  const parts: string[] = []
  if (sanitizedMessage) parts.push(`Message sent to ${messagesSent} chat(s).`)
  if (file) parts.push(`File "${file.filename}" sent to ${filesSent} chat(s).`)
  if (errors.length > 0) parts.push(`Errors: ${errors.join('; ')}`)

  logger.info('Notification sent via notify tool', {
    agentId: ctx.agentId,
    messagesSent,
    filesSent,
    errors: errors.length
  })

  // A requested payload that reached nobody because every attempt failed is a failed
  // tool call — otherwise the agent sees success while the user received nothing
  // (unsupported adapter, platform size reject, etc.). Zero recipients with no failed
  // attempts (no chats configured) stays a normal result.
  const messageFailed = sanitizedMessage !== undefined && messagesSent === 0
  const fileFailed = file !== undefined && filesSent === 0
  const deliveryFailed = errors.length > 0 && (messageFailed || fileFailed)

  return {
    content: [{ type: 'text', text: parts.join(' ') }],
    ...(deliveryFailed ? { isError: true } : {})
  }
}

export function registerNotifications(server: McpServer, ctx: AutonomyToolsContext) {
  const recipients = ctx.trustedNotifyChannels.map((channel) => `${channel.type} (${channel.id})`).join(', ')
  server.registerTool(
    NOTIFY_TOOL_NAME,
    {
      title: 'Send notifications',
      description: `${NOTIFY_DESCRIPTION} Configured recipients: ${recipients}.`,
      inputSchema: NotifyInputSchema
    },
    (args) => sendNotification(ctx, args)
  )
}
