import { application } from '@application'
import { loggerService } from '@logger'
import {
  RealtimeTurnOrder,
  upsertRealtimeTurn,
  type VoiceRealtimeTurn,
  type VoiceRealtimeEvent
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
    '[End of realtime voice conversation transcript. Treat this as completed prior context in this session.]'
  )
}

function buildTranscriptSummary(
  turns: readonly VoiceSessionTurnData[],
  submittedInstructions: readonly string[]
): string | undefined {
  const clean = (value: string) => value.replace(/\s+/g, ' ').trim()
  const truncate = (value: string, max = 160) => (value.length > max ? `${value.slice(0, max - 1)}…` : value)
  const primaryWork = submittedInstructions
    .map(clean)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)[0]
  if (primaryWork) return truncate(primaryWork)
  const substantive = turns
    .map((turn) => ({ role: turn.role, text: clean(turn.text) }))
    .filter(({ text }) => text.length >= 8)
  const candidate =
    substantive.filter((t) => t.role === 'assistant').sort((a, b) => b.text.length - a.text.length)[0] ??
    substantive.sort((a, b) => b.text.length - a.text.length)[0] ??
    turns.map((turn) => ({ role: turn.role, text: clean(turn.text) })).find(({ text }) => text.length > 0)
  return candidate ? truncate(candidate.text) : undefined
}

export interface RealtimeArchive {
  sessionId: string
  expectedContextId: string | null
  expectedHeadId: string | null
  requestId: string
  modelId: UniqueModelId
  voiceSession: Extract<VoiceSessionPartData, { status: 'stopped' }>
}

export function createRealtimeTranscript() {
  const order = new RealtimeTurnOrder()
  const turns: VoiceRealtimeTurn[] = []
  let draftUser = ''
  let draftId: string | undefined
  let rendererOwned = false

  function add(turn?: VoiceRealtimeTurn) {
    if (turn) upsertRealtimeTurn(turns, turn)
  }
  function flushUser() {
    if (draftUser.trim()) add(order.create('user', draftUser.trim(), false, draftId))
    draftUser = ''
    draftId = undefined
  }
  function recordTurn(turn: VoiceRealtimeTurn) {
    if (!rendererOwned) return
    if (turn.sequence !== undefined) order.continueAfter(turn.sequence)
    add(turn)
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
    finishAssistant: (interrupted: boolean, id?: string) => add(order.finishAssistant(interrupted, id)),
    reconnect() {
      flushUser()
      add(order.finishAssistant(true))
      return turns.slice(-24)
    },
    archive(
      startedAt: number,
      modelName: string,
      submittedInstructions: readonly string[],
      final?: readonly VoiceRealtimeTurn[]
    ) {
      for (const turn of final ?? []) recordTurn(turn)
      flushUser()
      add(order.finishAssistant())
      const storedTurns: VoiceSessionTurnData[] = []
      let previousBaseId: string | undefined
      for (const turn of turns) {
        const splitMatch = /^(.*)#(\d+)$/.exec(turn.id)
        const baseId = (splitMatch ? splitMatch[1] : turn.id).slice(0, 112)
        const last = storedTurns.at(-1)
        // Reassemble consecutive IPC chunks belonging to the same long WebRTC turn.
        if (splitMatch && last && previousBaseId === baseId && last.role === turn.role) {
          last.text += turn.text
          if (turn.interrupted) last.interrupted = true
          continue
        }
        const text = turn.text.trim()
        if (!text) continue
        previousBaseId = baseId
        storedTurns.push({ role: turn.role, text, ...(turn.interrupted && { interrupted: true }) })
      }
      for (const turn of storedTurns) turn.text = turn.text.trim()
      const endedAt = Date.now()
      const durationMs = Math.max(0, endedAt - startedAt)
      const summary = buildTranscriptSummary(storedTurns, submittedInstructions)
      return {
        status: 'stopped' as const,
        startedAt,
        endedAt,
        durationMs,
        ...(storedTurns.length && { turns: storedTurns, modelName, summary })
      }
    }
  }
}

export async function persistRealtimeArchive(archive: RealtimeArchive): Promise<OutputFor<'ai.voice.realtime.end'>> {
  const { voiceSession, modelId, ...binding } = archive
  try {
    const runtime = application.get('AgentSessionRuntimeService')
    if (!runtime.isVoiceContextCurrent(binding.sessionId, binding)) return {}
    if (!voiceSession.turns?.length) {
      return runtime.recordVoiceSessionMarker({ ...binding, ...voiceSession }) ? {} : { persistFailed: true }
    }
    const recorded = await runtime.recordExternalContext({
      ...binding,
      voiceSession,
      modelId,
      modelContext: formatVoiceModelContext(voiceSession.turns, voiceSession.durationMs, voiceSession.modelName)
    })
    if (!recorded) return { persistFailed: true }
    return {
      persistedMessageId: recorded.messageId,
      syncedToNative: recorded.syncedToNative,
      ...(recorded.syncFailed && { persistFailed: true })
    }
  } catch (error) {
    logger.warn('Failed to persist realtime voice conversation', { sessionId: binding.sessionId, error })
    return { persistFailed: true }
  }
}
