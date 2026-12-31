import { onTestFinished, vi } from 'vitest'

import type { AgentChannelEntity } from '@shared/data/api/schemas/agentChannels'

import type { ChannelAdapter } from '../../ChannelAdapter'
import { ChannelRuntime } from '../../ChannelRuntime'

export async function connectWithRuntime(adapter: ChannelAdapter, replace = () => adapter): Promise<ChannelRuntime> {
  const { channelId, channelType, agentId } = adapter
  const channel = { id: channelId, type: channelType, agentId, isActive: true } as AgentChannelEntity
  const runtime = new ChannelRuntime(channelId, {
    readDesired: () => ({ kind: 'connected', channel, agentId }),
    loadAdapter: vi.fn(async () => replace()).mockResolvedValueOnce(adapter),
    onMessage: vi.fn(),
    onCommand: vi.fn(),
    onCredentials: vi.fn(),
    onQrLogin: vi.fn(),
    onDynamicChatId: vi.fn(),
    onLog: vi.fn(),
    onStatus: vi.fn(),
    onError: vi.fn()
  })
  onTestFinished(() => runtime.dispose())
  await runtime.reconcile()
  return runtime
}
