import type { TranscriptContext } from '@earendil-works/pi-ai'
import { expect, it } from 'vitest'

import { getPendingPiReplay, type ReplayAssistantMessage } from './replayHistory'

const assistant: ReplayAssistantMessage = {
  role: 'assistant',
  api: 'anthropic-messages',
  provider: 'test',
  model: 'test-model',
  cherryReplayRouteId: 'route-1',
  stopReason: 'toolUse',
  timestamp: 2,
  usage: {
    input: 10,
    output: 2,
    totalTokens: 12,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 }
  },
  content: [
    { type: 'thinking', thinking: 'Signed reasoning', thinkingSignature: 'sig-1' },
    { type: 'toolCall', id: 'call_1', name: 'echo', arguments: { value: 1 } }
  ]
}

const baseMessages: TranscriptContext['messages'] = [
  { role: 'user', content: 'Run the tool', timestamp: 1 },
  assistant,
  {
    role: 'toolResult',
    toolCallId: 'call_1',
    toolName: 'echo',
    content: [{ type: 'text', text: '1' }],
    isError: false,
    timestamp: 3
  }
]

it('keeps the pending tool continuation when a shell-task completion notice trails the tool result', () => {
  const notice = {
    role: 'user' as const,
    content: '[Automatic background Bash task completion event]\n[Background Bash task updates] []',
    timestamp: 4
  }
  const context: TranscriptContext = { messages: [...baseMessages, notice] }
  expect(getPendingPiReplay(context)).toBe(assistant)
})

it('treats a real user message after the tool result as a new turn boundary', () => {
  const context: TranscriptContext = {
    messages: [...baseMessages, { role: 'user', content: 'Actually do this instead', timestamp: 4 }]
  }
  expect(getPendingPiReplay(context)).toBeUndefined()
})
