import { application } from '@application'
import { loggerService } from '@logger'
import {
  RealtimeTurnOrder,
  upsertRealtimeTurn,
  type VoiceRealtimeEvent,
  type VoiceRealtimeTurn
} from '@shared/ai/voice'
import type { UniqueModelId } from '@shared/data/types/model'
import type { VoiceSessionPartData, VoiceSessionTurnData } from '@shared/data/types/uiParts'
import type { OutputFor } from '@shared/ipc/types'

const logger = loggerService.withContext('realtimeTranscript')

function formatDuration(durationMs: number): string {
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${totalSeconds}s`
}

/** Formats prior realtime turns solely for reconnecting the realtime voice model itself (never fed to pi-durable). */
export function formatVoiceModelContext(
  turns: readonly VoiceSessionTurnData[],
  durationMs: number,
  modelName?: string
): string {
  const body = turns
    .map((turn) => {
      const speaker = turn.role === 'user' ? 'User' : 'Assistant'
      const suffix = turn.interrupted ? ' (interrupted)' : ''
      return `${speaker}${suffix}: ${turn.text.trim()}`
    })
    .join('\n')
  return (
    `[Realtime voice conversation transcript (duration: ${formatDuration(durationMs)}${modelName ? `, model: ${modelName}` : ''})]\n` +
    `${body}\n` +
    '[End of realtime voice conversation transcript. Treat this as completed prior context in this voice call.]'
  )
}

export interface RealtimeArchive {
  sessionId: string
  expectedContextId: string | null
  expectedHeadId: string | null
  callId: string
  requestId: string
  modelId: UniqueModelId
  modelName?: string
  turns: readonly VoiceRealtimeTurn[]
  voiceSession: Extract<VoiceSessionPartData, { status: 'stopped' }>
}

function normalizeTurnChunks(rawTurns: readonly VoiceRealtimeTurn[]): VoiceRealtimeTurn[] {
  const merged: VoiceRealtimeTurn[] = []
  let previousBaseId: string | undefined
  for (const turn of rawTurns) {
    const splitMatch = /^(.*)#(\d+)$/.exec(turn.id)
    const baseId = (splitMatch ? splitMatch[1] : turn.id).slice(0, 112)
    const last = merged.at(-1)
    if (splitMatch && last && previousBaseId === baseId && last.role === turn.role) {
      last.text += turn.text
      if (turn.interrupted) last.interrupted = true
      continue
    }
    const text = turn.text.trim()
    if (!text) continue
    previousBaseId = baseId
    merged.push({
      ...turn,
      id: baseId,
      text,
      ...(turn.interrupted && { interrupted: true })
    })
  }
  for (const turn of merged) turn.text = turn.text.trim()
  return merged
}

export function createRealtimeTranscript(onCommitTurn?: (turn: VoiceRealtimeTurn) => void) {
  const order = new RealtimeTurnOrder()
  const turns: VoiceRealtimeTurn[] = []
  const chunkGroups = new Map<string, { turn: VoiceRealtimeTurn; chunks: Map<number, string> }>()
  let draftUser = ''
  let draftId: string | undefined
  let rendererOwned = false

  function emitCommitted(turn: VoiceRealtimeTurn) {
    const trimmed = turn.text.trim()
    if (!trimmed) return
    onCommitTurn?.({ ...turn, text: trimmed })
  }

  function add(turn?: VoiceRealtimeTurn, commit = true) {
    if (!turn) return
    const saved = upsertRealtimeTurn(turns, turn)
    if (commit) emitCommitted(saved)
  }

  function flushUser() {
    if (draftUser.trim()) add(order.create('user', draftUser.trim(), false, draftId))
    draftUser = ''
    draftId = undefined
  }

  function flushAssistant(interrupted = false, id?: string) {
    add(order.finishAssistant(interrupted, id))
  }

  function recordTurn(turn: VoiceRealtimeTurn) {
    if (!rendererOwned) return
    if (turn.sequence !== undefined) order.continueAfter(turn.sequence)
    const splitMatch = /^(.*)#(\d+)$/.exec(turn.id)
    if (splitMatch) {
      const baseId = splitMatch[1].slice(0, 112)
      const partIndex = Number(splitMatch[2])
      upsertRealtimeTurn(turns, turn)
      const group = chunkGroups.get(baseId)
      if (group && group.turn.role === turn.role) {
        group.chunks.set(partIndex, turn.text)
        const combined = [...group.chunks.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, chunk]) => chunk)
          .join('')
        group.turn = {
          ...group.turn,
          text: combined,
          ...(turn.interrupted && { interrupted: true })
        }
        emitCommitted(group.turn)
        return
      }
      const assembled: VoiceRealtimeTurn = { ...turn, id: baseId }
      chunkGroups.set(baseId, { turn: assembled, chunks: new Map([[partIndex, turn.text]]) })
      emitCommitted(assembled)
      return
    }
    const baseId = turn.id.slice(0, 112)
    chunkGroups.set(baseId, { turn: { ...turn, id: baseId }, chunks: new Map([[0, turn.text]]) })
    add(turn, true)
  }

  return {
    recordTurn,
    setTransport(transport: 'ws' | 'webrtc') {
      rendererOwned = transport === 'webrtc'
    },
    reserve: (id?: string) => order.reserve(id),
    user(event: Extract<VoiceRealtimeEvent, { type: 'user_transcript' }>) {
      draftUser = event.text
      draftId = event.itemId
      if (event.final) flushUser()
      else order.reserve(draftId)
    },
    text(text: string) {
      flushUser()
      add(order.create('user', text))
    },
    assistant: (event: Extract<VoiceRealtimeEvent, { type: 'assistant_transcript' }>) =>
      add(order.updateAssistant(event)),
    finishAssistant: flushAssistant,
    flushUser,
    flushBeforeWork(acknowledgment?: string): boolean {
      flushUser()
      flushAssistant(false)
      const latest = turns.at(-1)
      const ack = acknowledgment?.trim()
      if (ack && latest?.role !== 'assistant') {
        add(order.create('assistant', ack))
        return true
      }
      return false
    },
    reconnect() {
      flushUser()
      flushAssistant(true)
      return normalizeTurnChunks(turns).slice(-24)
    },
    archive(startedAt: number, final?: readonly VoiceRealtimeTurn[]) {
      for (const turn of final ?? []) recordTurn(turn)
      flushUser()
      flushAssistant(false)
      const endedAt = Date.now()
      const durationMs = Math.max(0, endedAt - startedAt)
      return {
        turns: normalizeTurnChunks(turns),
        voiceSession: {
          status: 'stopped' as const,
          startedAt,
          endedAt,
          durationMs
        }
      }
    }
  }
}

export async function persistRealtimeArchive(archive: RealtimeArchive): Promise<OutputFor<'ai.voice.realtime.end'>> {
  const { voiceSession, turns, callId, modelId, modelName, ...binding } = archive
  try {
    const runtime = application.get('AgentSessionRuntimeService')
    if (!runtime.isVoiceContextCurrent(binding.sessionId, binding)) return {}
    let headId = binding.expectedHeadId
    for (const turn of turns) {
      const saved = runtime.recordVoiceTurn({
        sessionId: binding.sessionId,
        expectedContextId: binding.expectedContextId,
        expectedHeadId: headId,
        callId,
        turnId: turn.id,
        role: turn.role,
        text: turn.text,
        interrupted: turn.interrupted,
        ...(turn.role === 'assistant' && { modelId, modelName })
      })
      if (!saved) return { persistFailed: true }
      headId = saved.messageId
    }
    const marker = runtime.recordVoiceSessionMarker({
      sessionId: binding.sessionId,
      expectedContextId: binding.expectedContextId,
      expectedHeadId: headId,
      requestId: binding.requestId,
      ...voiceSession
    })
    return marker ? { persistedMessageId: marker.messageId } : { persistFailed: true }
  } catch (error) {
    logger.warn('Failed to persist realtime voice conversation', { sessionId: binding.sessionId, error })
    return { persistFailed: true }
  }
}
