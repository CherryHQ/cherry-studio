import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { type RealtimeVoiceSnapshot, realtimeVoiceService } from '@renderer/services/voice'
import { messagePartsAt } from '@renderer/utils/message/messagePartRows'
import type { CherryUIMessage } from '@shared/data/types/message'
import { withCherryMeta } from '@shared/data/types/uiParts'

import { isLiveVoiceMessageId, useRealtimeVoiceMessages } from '../useRealtimeVoiceMessages'

const hoisted = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  let state: RealtimeVoiceSnapshot = {
    sessionId: 'call-live-1',
    phase: 'listening',
    muted: false,
    outputMuted: false,
    turns: [],
    userTranscript: '',
    assistantTranscript: ''
  }
  class FakeController {
    subscribe = (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
    getSnapshot = () => state
    getSessionId = () => state.sessionId
    start = vi.fn(async () => {})
    end = vi.fn(async () => ({}))
  }
  return {
    FakeController,
    listeners,
    setState(next: Partial<RealtimeVoiceSnapshot>) {
      state = { ...state, ...next }
      for (const listener of listeners) listener()
    },
    reset() {
      listeners.clear()
      state = {
        sessionId: 'call-live-1',
        phase: 'listening',
        muted: false,
        outputMuted: false,
        turns: [],
        userTranscript: '',
        assistantTranscript: ''
      }
    }
  }
})

vi.mock('@renderer/services/voice/RealtimeVoiceController', () => ({
  RealtimeVoiceController: hoisted.FakeController
}))
vi.mock('@renderer/services/voice/VoiceService', () => ({
  toVoiceDomainError: (e: unknown) => e,
  voiceService: {
    getMicrophoneStatus: vi.fn(async () => 'granted'),
    endRealtime: vi.fn(async () => ({}))
  }
}))

const topicId = 'agent-session:sess-voice-1'

beforeEach(() => {
  realtimeVoiceService.resetForTest()
  hoisted.reset()
})

describe('useRealtimeVoiceMessages', () => {
  it('returns the exact persisted arrays untouched when no voice call is active on this session', () => {
    const persisted: CherryUIMessage[] = [
      { id: 'm-1', role: 'user', parts: [{ type: 'text', text: 'Hello' }], partIds: ['p-1'] }
    ]
    const parts = { 'm-1': persisted[0].parts }
    const { result } = renderHook(() => useRealtimeVoiceMessages(topicId, persisted, parts))
    expect(result.current.messages).toBe(persisted)
    expect(result.current.partsByMessageId).toBe(parts)
  })

  it('projects live user/assistant transcripts into the message list and deduplicates once persisted rows arrive', async () => {
    await realtimeVoiceService.openCall({
      topicId,
      modelName: 'GPT Realtime',
      options: { topicId, modelId: 'openai::gpt-realtime' }
    })

    const initialMessages: CherryUIMessage[] = []
    const initialParts: Record<string, CherryUIMessage['parts']> = {}
    const { result, rerender } = renderHook(
      ({ messages, parts }) => useRealtimeVoiceMessages(topicId, messages, parts),
      { initialProps: { messages: initialMessages, parts: initialParts } }
    )

    // Streaming user speech appears as a live user bubble in the message list.
    act(() => hoisted.setState({ userTranscript: '帮我查一下日志' }))
    expect(result.current.messages).toHaveLength(1)
    expect(result.current.messages[0].role).toBe('user')
    expect(isLiveVoiceMessageId(result.current.messages[0].id)).toBe(true)
    expect(messagePartsAt(result.current.partsByMessageId, result.current.messages[0].id)?.[0]).toMatchObject({
      type: 'text',
      text: '帮我查一下日志'
    })

    // Turn commits before SQLite row arrives -> bridges seamlessly with zero blink while assistant starts replying.
    act(() =>
      hoisted.setState({
        userTranscript: '',
        turns: [{ id: 'turn-0', role: 'user', text: '帮我查一下日志', timestamp: 1 }],
        assistantTranscript: '好的，我让后台智能体去查。'
      })
    )
    expect(result.current.messages.map((m) => [m.role, m.parts[0]])).toEqual([
      ['user', expect.objectContaining({ text: '帮我查一下日志' })],
      ['assistant', expect.objectContaining({ text: '好的，我让后台智能体去查。' })]
    ])

    // Once the persisted SQLite user voice turn arrives with matching callId + turnId, live turn deduplicates cleanly.
    const persistedUserPart = withCherryMeta(
      { type: 'text' as const, text: '帮我查一下日志' },
      { voiceTurn: { callId: 'call-live-1', turnId: 'turn-0' } }
    )
    const persistedUser: CherryUIMessage = {
      id: 'db-msg-1',
      role: 'user',
      parts: [persistedUserPart],
      partIds: ['db-part-1']
    }
    rerender({ messages: [persistedUser], parts: { 'db-msg-1': [persistedUserPart] } })

    expect(result.current.messages.map((m) => m.id)).toEqual(['db-msg-1', 'voice-live-draft-assistant:call-live-1:0'])

    // A later turn with identical text ("帮我查一下日志") still renders live until its own turnId persists.
    act(() =>
      hoisted.setState({
        assistantTranscript: '',
        turns: [
          { id: 'turn-0', role: 'user', text: '帮我查一下日志', timestamp: 1 },
          { id: 'turn-2', role: 'user', text: '帮我查一下日志', timestamp: 2 }
        ]
      })
    )
    expect(result.current.messages.map((m) => m.id)).toEqual(['db-msg-1', 'voice-live-turn:call-live-1:turn-2'])

    // When WS sequence drifts so persisted turnId differs from renderer turnId, unmatched role+text still deduplicates.
    const driftedPersistedPart = withCherryMeta(
      { type: 'text' as const, text: '帮我查一下日志' },
      { voiceTurn: { callId: 'call-live-1', turnId: 'main-seq-99' } }
    )
    const driftedPersisted: CherryUIMessage = {
      id: 'db-msg-2',
      role: 'user',
      parts: [driftedPersistedPart],
      partIds: ['db-part-2']
    }
    rerender({
      messages: [persistedUser, driftedPersisted],
      parts: { 'db-msg-1': [persistedUserPart], 'db-msg-2': [driftedPersistedPart] }
    })
    expect(result.current.messages.map((m) => m.id)).toEqual(['db-msg-1', 'db-msg-2'])
  })

  it('gives every utterance its own draft id', async () => {
    await realtimeVoiceService.openCall({
      topicId,
      modelName: 'GPT Realtime',
      options: { topicId, modelId: 'openai::gpt-realtime' }
    })
    const messages: CherryUIMessage[] = []
    const parts = {}
    const { result } = renderHook(() => useRealtimeVoiceMessages(topicId, messages, parts))

    act(() => hoisted.setState({ userTranscript: 'Check' }))
    const firstDraftId = result.current.messages[0].id
    act(() => hoisted.setState({ userTranscript: 'Check the logs' }))
    expect(result.current.messages.map((m) => m.id)).toEqual([firstDraftId])

    act(() =>
      hoisted.setState({
        userTranscript: 'Then deploy',
        turns: [{ id: 'turn-0', role: 'user', text: 'Check the logs', timestamp: 1 }]
      })
    )
    expect(result.current.messages).toHaveLength(2)
    expect(result.current.messages.map((m) => m.id)).not.toContain(firstDraftId)
  })

  it('scrolls to the end when the call first appears and leaves later growth to the list', async () => {
    await realtimeVoiceService.openCall({
      topicId,
      modelName: 'GPT Realtime',
      options: { topicId, modelId: 'openai::gpt-realtime' }
    })
    const scrollToEnd = vi.fn()
    const messages: CherryUIMessage[] = []
    const parts = {}
    renderHook(() => useRealtimeVoiceMessages(topicId, messages, parts, scrollToEnd))
    expect(scrollToEnd).not.toHaveBeenCalled()

    act(() => hoisted.setState({ userTranscript: 'Check' }))
    expect(scrollToEnd).toHaveBeenCalledTimes(1)

    act(() => hoisted.setState({ userTranscript: 'Check the logs' }))
    act(() => hoisted.setState({ userTranscript: '' }))
    act(() => hoisted.setState({ assistantTranscript: 'Looking now' }))
    expect(scrollToEnd).toHaveBeenCalledTimes(1)
  })
})
