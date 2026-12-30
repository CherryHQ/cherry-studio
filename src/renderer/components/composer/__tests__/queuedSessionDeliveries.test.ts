import { describe, expect, it } from 'vitest'

import type { CherryUIMessage } from '@shared/data/types/message'

import { getQueuedSessionDeliveries } from '../queuedSessionDeliveries'

function deliveryMessage(
  id: string,
  status: 'accepted' | 'delivering' | 'consumed' | 'failed',
  overrides: Partial<CherryUIMessage> = {}
): CherryUIMessage {
  return {
    id,
    role: 'user',
    parts: [
      {
        type: 'text',
        text: '\n### `run` [repo](https://example.com)\nDetails'
      }
    ],
    metadata: {
      delivery: {
        status,
        sender: { agentId: 'agent-1', sessionId: `sender-${id}` },
        senderSnapshot: { agentName: 'Worker', sessionName: 'Research' }
      }
    },
    ...overrides
  } as unknown as CherryUIMessage
}

describe('getQueuedSessionDeliveries', () => {
  it('keeps only accepted cross-Session deliveries and extracts a clean preview', () => {
    const result = getQueuedSessionDeliveries([
      deliveryMessage('accepted', 'accepted'),
      deliveryMessage('delivering', 'delivering'),
      deliveryMessage('consumed', 'consumed'),
      deliveryMessage('assistant', 'accepted', { role: 'assistant' })
    ])

    expect(result).toEqual([
      {
        id: 'accepted',
        senderAgentName: 'Worker',
        senderSessionName: 'Research',
        senderSessionId: 'sender-accepted',
        previewText: 'run repo'
      }
    ])
  })

  it('falls back to sender ids and omits a missing preview', () => {
    const message = deliveryMessage('accepted', 'accepted', { parts: [] })
    const delivery = message.metadata?.delivery
    if (delivery) delivery.senderSnapshot = undefined

    expect(getQueuedSessionDeliveries([message])).toEqual([
      {
        id: 'accepted',
        senderAgentName: 'agent-1',
        senderSessionName: 'sender-accepted',
        senderSessionId: 'sender-accepted',
        previewText: undefined
      }
    ])
  })
})
