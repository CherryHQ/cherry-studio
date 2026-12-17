import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'

import { useActiveRealtimeVoice } from '@renderer/hooks/useRealtimeVoice'
import type { ActiveRealtimeVoiceCall, RealtimeVoiceSnapshot } from '@renderer/services/voice'
import { type MessagePartRows, messagePartsAt, PartOverrides } from '@renderer/utils/message/messagePartRows'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import { readVoiceTurnMeta, withCherryMeta } from '@shared/data/types/uiParts'

export const LIVE_VOICE_MESSAGE_PREFIX = 'voice-live-'

export function isLiveVoiceMessageId(messageId: string): boolean {
  return messageId.startsWith(LIVE_VOICE_MESSAGE_PREFIX)
}

const EMPTY_SNAPSHOT: RealtimeVoiceSnapshot = {
  phase: 'idle',
  supportsWork: false,
  muted: false,
  outputMuted: false,
  outputDeviceId: null,
  turns: [],
  userTranscript: '',
  assistantTranscript: ''
}

const NOOP_SUBSCRIBE = () => () => {}

function buildLiveVoiceRows(
  call: ActiveRealtimeVoiceCall,
  snapshot: RealtimeVoiceSnapshot,
  messages: CherryUIMessage[],
  partsByMessageId: MessagePartRows
): { messages: CherryUIMessage[]; partsByMessageId: MessagePartRows; signature: string } {
  const callSessionId = snapshot.sessionId ?? call.controller.getSessionId?.() ?? call.id
  const persistedTurnIds = new Set<string>()
  const persistedByRoleText: Array<{ turnId: string; key: string }> = []

  for (const message of messages) {
    const parts = messagePartsAt(partsByMessageId, message.id) ?? message.parts ?? []
    for (const part of parts) {
      const meta = readVoiceTurnMeta(part)
      if (!meta || meta.callId !== callSessionId) continue
      persistedTurnIds.add(meta.turnId)
      if (part.type === 'text') {
        persistedByRoleText.push({ turnId: meta.turnId, key: `${message.role}:${part.text.trim()}` })
      }
    }
  }

  const liveTurnIds = new Set(snapshot.turns.flatMap((turn) => [turn.id, turn.id.replace(/#\d+$/, '').slice(0, 112)]))
  const unmatchedPersistedTextCounts = new Map<string, number>()
  for (const entry of persistedByRoleText) {
    if (!liveTurnIds.has(entry.turnId)) {
      unmatchedPersistedTextCounts.set(entry.key, (unmatchedPersistedTextCounts.get(entry.key) ?? 0) + 1)
    }
  }

  const additions: CherryUIMessage[] = []
  const liveParts = new Map<string, CherryMessagePart[]>()

  for (const turn of snapshot.turns) {
    const text = turn.text.trim()
    if (!text) continue
    const baseId = turn.id.replace(/#\d+$/, '').slice(0, 112)
    if (persistedTurnIds.has(turn.id) || persistedTurnIds.has(baseId)) continue
    const key = `${turn.role}:${text}`
    const unmatchedCount = unmatchedPersistedTextCounts.get(key) ?? 0
    if (unmatchedCount > 0) {
      unmatchedPersistedTextCounts.set(key, unmatchedCount - 1)
      continue
    }
    const id = `${LIVE_VOICE_MESSAGE_PREFIX}turn:${callSessionId}:${baseId}`
    const part: CherryMessagePart = withCherryMeta(
      { type: 'text' as const, text },
      {
        voiceTurn: {
          callId: callSessionId,
          turnId: baseId,
          ...(turn.role === 'assistant' && { modelName: call.modelName }),
          ...(turn.interrupted && { interrupted: true })
        }
      }
    )
    additions.push({
      id,
      role: turn.role,
      parts: [part],
      partIds: [`${id}:0`],
      metadata: {
        status: 'success',
        ...(turn.role === 'assistant' && { modelId: call.options.modelId })
      }
    })
    liveParts.set(id, [part])
  }

  const liveUser = snapshot.userTranscript.trim()
  if (liveUser) {
    const id = `${LIVE_VOICE_MESSAGE_PREFIX}draft-user:${callSessionId}`
    const part: CherryMessagePart = withCherryMeta(
      { type: 'text' as const, text: liveUser, state: 'streaming' as const },
      { voiceTurn: { callId: callSessionId, turnId: '__draft_user__' } }
    )
    additions.push({
      id,
      role: 'user',
      parts: [part],
      partIds: [`${id}:0`],
      metadata: { status: 'success' }
    })
    liveParts.set(id, [part])
  }

  const liveAssistant = snapshot.assistantTranscript.trim()
  if (liveAssistant) {
    const id = `${LIVE_VOICE_MESSAGE_PREFIX}draft-assistant:${callSessionId}`
    const part: CherryMessagePart = withCherryMeta(
      { type: 'text' as const, text: liveAssistant, state: 'streaming' as const },
      { voiceTurn: { callId: callSessionId, turnId: '__draft_assistant__', modelName: call.modelName } }
    )
    additions.push({
      id,
      role: 'assistant',
      parts: [part],
      partIds: [`${id}:0`],
      metadata: { status: 'pending', modelId: call.options.modelId }
    })
    liveParts.set(id, [part])
  }

  if (!additions.length) {
    return { messages, partsByMessageId, signature: '' }
  }

  const signature = `${additions.length}:${liveUser.length}:${liveAssistant.length}:${additions.at(-1)?.id ?? ''}`
  return {
    messages: [...messages, ...additions],
    partsByMessageId: new PartOverrides(partsByMessageId, liveParts),
    signature
  }
}

/**
 * Projects active realtime voice turns and streaming transcripts directly into the Agent message list
 * until their persisted SQLite rows arrive, ensuring zero-blink, zero-duplicate Codex-style rendering.
 */
export function useRealtimeVoiceMessages(
  sessionTopicId: string,
  messages: CherryUIMessage[],
  partsByMessageId: MessagePartRows,
  onScrollToEnd?: () => void
): { messages: CherryUIMessage[]; partsByMessageId: MessagePartRows } {
  const activeCall = useActiveRealtimeVoice(sessionTopicId)
  const snapshot = useSyncExternalStore(
    activeCall ? activeCall.controller.subscribe : NOOP_SUBSCRIBE,
    activeCall ? activeCall.controller.getSnapshot : () => EMPTY_SNAPSHOT
  )

  const projected = useMemo(() => {
    if (!activeCall) return { messages, partsByMessageId, signature: '' }
    return buildLiveVoiceRows(activeCall, snapshot, messages, partsByMessageId)
  }, [activeCall, messages, partsByMessageId, snapshot])

  const lastSignatureRef = useRef('')
  const scrollToEndRef = useRef(onScrollToEnd)
  scrollToEndRef.current = onScrollToEnd
  useEffect(() => {
    if (projected.signature && projected.signature !== lastSignatureRef.current) {
      lastSignatureRef.current = projected.signature
      scrollToEndRef.current?.()
    } else if (!projected.signature) {
      lastSignatureRef.current = ''
    }
  }, [projected.signature])

  return { messages: projected.messages, partsByMessageId: projected.partsByMessageId }
}
