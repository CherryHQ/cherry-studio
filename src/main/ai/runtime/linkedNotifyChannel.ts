import { agentChannelService as channelService } from '@data/services/AgentChannelService'
import type { AgentChannelEntity } from '@shared/data/api/schemas/agentChannels'

export type NotifyChannel = Pick<AgentChannelEntity, 'id' | 'type'>
export type LinkedChannelSnapshot = NotifyChannel | null

export interface AgentNotificationContext {
  // Channel binding changes which servers a session can mount, even when recipients stay the same.
  sourceChannel: NotifyChannel | null
  channels: readonly NotifyChannel[]
  allowAnyOwnedChannel: boolean
}

/**
 * The Session's linked channel, or null unless it belongs to `agentId`. The ownership check is the
 * boundary that keeps one Agent's task output out of another's channel — never project without it.
 */
export function resolveLinkedNotifyChannel(sessionId: string, agentId: string): LinkedChannelSnapshot {
  const channel = channelService.findBySessionId(sessionId)
  return channel?.agentId === agentId ? { id: channel.id, type: channel.type } : null
}

/**
 * Whether any channel is currently bound to this Agent (#25615). Fail closed:
 * a lookup error counts as bound, so an unconfirmed inherited profile is
 * withheld rather than risking delivery to a channel audience (headless
 * scheduled-task and MCP-event runs of a channel-bound Agent can reach
 * channel subscribers while their sessions classify as desktop sessions).
 */
export function agentHasChannelBinding(agentId: string): boolean {
  if (!agentId) return false
  try {
    return channelService.hasBoundChannel(agentId)
  } catch {
    return true
  }
}
