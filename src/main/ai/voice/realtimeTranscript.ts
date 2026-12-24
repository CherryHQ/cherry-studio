import { application } from '@application'
import { loggerService } from '@logger'
import {
  RealtimeTurnOrder,
  upsertRealtimeTurn,
  type VoiceRealtimeEvent,
  type VoiceRealtimeTurn
} from '@shared/ai/voice'
import type { UniqueModelId } from '@shared/data/types/model'
import type { VoiceSessionPartData } from '@shared/data/types/uiParts'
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
  turns: readonly Pick<VoiceRealtimeTurn, 'role' | 'text' | 'interrupted'>[],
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

function normalizeBaseTurnId(id: string): { baseId: string; partIndex?: number } {
  const splitMatch = /^(.*)#(\d+)$/.exec(id)
  if (splitMatch) {
    return { baseId: splitMatch[1].slice(0, 112), partIndex: Number(splitMatch[2]) }
  }
  return { baseId: id.slice(0, 112) }
}

function turnSignature(turn: Pick<VoiceRealtimeTurn, 'role' | 'text' | 'interrupted'>): string {
  return `${turn.role}\0${turn.text.trim()}\0${turn.interrupted ? 1 : 0}`
}

function normalizeTurnChunks(rawTurns: readonly VoiceRealtimeTurn[]): VoiceRealtimeTurn[] {
  const merged: VoiceRealtimeTurn[] = []
  const byBaseId = new Map<string, { turn: VoiceRealtimeTurn; chunks: Map<number, string> }>()
  for (const turn of rawTurns) {
    const { baseId, partIndex } = normalizeBaseTurnId(turn.id)
    if (partIndex !== undefined) {
      const existing = byBaseId.get(baseId)
      if (existing && existing.turn.role === turn.role) {
        existing.chunks.set(partIndex, turn.text)
        existing.turn.text = [...existing.chunks.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, chunk]) => chunk)
          .join('')
        if (turn.interrupted) existing.turn.interrupted = true
        continue
      }
      const assembled: VoiceRealtimeTurn = {
        ...turn,
        id: baseId,
        ...(turn.interrupted && { interrupted: true })
      }
      byBaseId.set(baseId, { turn: assembled, chunks: new Map([[partIndex, turn.text]]) })
      merged.push(assembled)
      continue
    }
    if (!turn.text.trim()) continue
    const existing = byBaseId.get(baseId)
    if (existing && existing.turn.role === turn.role) {
      existing.chunks.set(0, turn.text)
      existing.turn.text = [...existing.chunks.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, chunk]) => chunk)
        .join('')
      if (turn.interrupted) existing.turn.interrupted = true
      continue
    }
    const entry: VoiceRealtimeTurn = {
      ...turn,
      id: baseId,
      text: turn.text,
      ...(turn.interrupted && { interrupted: true })
    }
    byBaseId.set(baseId, { turn: entry, chunks: new Map([[0, turn.text]]) })
    merged.push(entry)
  }
  const result: VoiceRealtimeTurn[] = []
  for (const turn of merged) {
    const text = turn.text.trim()
    if (!text) continue
    turn.text = text
    result.push(turn)
  }
  return result
}

const DEFERRED_COMMIT_TIMEOUT_MS = 2500
const BEFORE_WORK_WAIT_MS = 500

export function createRealtimeTranscript(
  onCommitTurn?: (turn: VoiceRealtimeTurn) => boolean | void,
  options?: { deferredCommitTimeoutMs?: number; beforeWorkWaitMs?: number }
) {
  const order = new RealtimeTurnOrder()
  const turns: VoiceRealtimeTurn[] = []
  const chunkGroups = new Map<string, { turn: VoiceRealtimeTurn; chunks: Map<number, string> }>()
  const persistedSignatures = new Map<string, string>()
  const deferredCommits = new Map<string, VoiceRealtimeTurn>()
  const deferredTimeoutMs = options?.deferredCommitTimeoutMs ?? DEFERRED_COMMIT_TIMEOUT_MS
  const beforeWorkWaitMs = options?.beforeWorkWaitMs ?? BEFORE_WORK_WAIT_MS
  const pendingWaiters = new Set<() => void>()
  let deferredTimer: ReturnType<typeof setTimeout> | undefined
  let rendererPendingSequence: number | undefined
  let draftUser = ''
  let draftId: string | undefined
  let rendererOwned = false
  let stopped = false

  function notifyPendingWaiters() {
    for (const notify of [...pendingWaiters]) notify()
  }

  function effectivePendingSequence(): number | undefined {
    return rendererOwned ? rendererPendingSequence : order.earliestPendingSequence()
  }

  function clearDeferredTimer() {
    if (deferredTimer) {
      clearTimeout(deferredTimer)
      deferredTimer = undefined
    }
  }

  function commitNow(turn: VoiceRealtimeTurn) {
    if (onCommitTurn?.(turn) === true) {
      persistedSignatures.set(turn.id, turnSignature(turn))
    }
  }

  function flushDeferredCommits(force = false) {
    if (deferredCommits.size === 0) {
      clearDeferredTimer()
      return
    }
    const earliestPending = force ? undefined : effectivePendingSequence()
    const ready = [...deferredCommits.values()]
      .filter((turn) => earliestPending === undefined || (turn.sequence ?? Number.MAX_SAFE_INTEGER) < earliestPending)
      .sort((a, b) => (a.sequence ?? Number.MAX_SAFE_INTEGER) - (b.sequence ?? Number.MAX_SAFE_INTEGER))
    for (const turn of ready) {
      deferredCommits.delete(turn.id)
      commitNow(turn)
    }
    if (force && ready.length > 0) {
      const maxSeq = Math.max(...ready.map((t) => t.sequence ?? -1))
      if (maxSeq >= 0) {
        order.dropPendingBefore(maxSeq)
        if (rendererOwned && rendererPendingSequence !== undefined && rendererPendingSequence < maxSeq) {
          rendererPendingSequence = undefined
        }
      }
    }
    if (deferredCommits.size === 0) {
      clearDeferredTimer()
    }
  }

  function emitCommitted(turn: VoiceRealtimeTurn) {
    const trimmed = turn.text.trim()
    if (!trimmed) return
    const normalized: VoiceRealtimeTurn = { ...turn, id: turn.id.slice(0, 112), text: trimmed }
    const earliestPending = effectivePendingSequence()
    if (earliestPending !== undefined && normalized.sequence !== undefined && normalized.sequence > earliestPending) {
      deferredCommits.set(normalized.id, normalized)
      deferredTimer ??= setTimeout(() => {
        deferredTimer = undefined
        flushDeferredCommits(true)
      }, deferredTimeoutMs)
      return
    }
    commitNow(normalized)
    flushDeferredCommits(false)
  }

  function add(turn?: VoiceRealtimeTurn, commit = true) {
    if (!turn) return
    const normalized: VoiceRealtimeTurn = { ...turn, id: turn.id.slice(0, 112) }
    const saved = upsertRealtimeTurn(turns, normalized)
    if (commit) emitCommitted(saved)
  }

  function flushUser(commit = true) {
    if (draftUser.trim()) add(order.create('user', draftUser.trim(), false, draftId), commit)
    draftUser = ''
    draftId = undefined
  }

  function flushAssistant(interrupted = false, id?: string, commit = true) {
    add(order.finishAssistant(interrupted, id), commit)
  }

  function recordTurn(turn: VoiceRealtimeTurn, commit = true, pendingSequence?: number) {
    if (!rendererOwned) return
    if (commit) rendererPendingSequence = pendingSequence
    if (turn.sequence !== undefined) order.continueAfter(turn.sequence)
    const { baseId, partIndex } = normalizeBaseTurnId(turn.id)
    if (partIndex !== undefined) {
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
        if (commit) emitCommitted(group.turn)
        return
      }
      const assembled: VoiceRealtimeTurn = { ...turn, id: baseId }
      chunkGroups.set(baseId, { turn: assembled, chunks: new Map([[partIndex, turn.text]]) })
      if (commit) emitCommitted(assembled)
      return
    }
    const normalized: VoiceRealtimeTurn = { ...turn, id: baseId }
    chunkGroups.set(baseId, { turn: normalized, chunks: new Map([[0, turn.text]]) })
    add(normalized, commit)
  }

  return {
    recordTurn: (turn: VoiceRealtimeTurn, pendingSequence?: number) => recordTurn(turn, true, pendingSequence),
    setTransport(transport: 'ws' | 'webrtc') {
      rendererOwned = transport === 'webrtc'
      if (!rendererOwned) rendererPendingSequence = undefined
    },
    reserve: (id?: string) => order.reserve(id),
    user(event: Extract<VoiceRealtimeEvent, { type: 'user_transcript' }>) {
      draftUser = event.text
      draftId = event.itemId
      if (event.final) {
        flushUser()
        if (order.earliestPendingSequence() === undefined) notifyPendingWaiters()
      } else order.reserve(draftId)
    },
    assistant: (event: Extract<VoiceRealtimeEvent, { type: 'assistant_transcript' }>) =>
      add(order.updateAssistant(event)),
    finishAssistant: (interrupted = false, id?: string) => flushAssistant(interrupted, id),
    async flushBeforeWork(acknowledgment?: string): Promise<void> {
      if (!rendererOwned && order.earliestPendingSequence() !== undefined) {
        await new Promise<void>((resolve) => {
          let settled = false
          const finish = () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            pendingWaiters.delete(finish)
            resolve()
          }
          const timer = setTimeout(finish, beforeWorkWaitMs)
          pendingWaiters.add(finish)
        })
      }
      if (stopped) return
      flushUser()
      flushAssistant(false)
      flushDeferredCommits(true)
      order.clearPending()
      rendererPendingSequence = undefined
      notifyPendingWaiters()
      const latest = turns.at(-1)
      const ack = acknowledgment?.trim()
      if (ack && latest?.role !== 'assistant') {
        add(order.create('assistant', ack))
      }
    },
    reconnect() {
      flushUser()
      flushAssistant(true)
      flushDeferredCommits(true)
      order.clearPending()
      rendererPendingSequence = undefined
      notifyPendingWaiters()
      return normalizeTurnChunks(turns).slice(-24)
    },
    archive(startedAt: number, final?: readonly VoiceRealtimeTurn[]) {
      stopped = true
      clearDeferredTimer()
      deferredCommits.clear()
      notifyPendingWaiters()
      for (const turn of final ?? []) recordTurn(turn, false)
      flushUser(false)
      flushAssistant(false, undefined, false)
      const endedAt = Date.now()
      const durationMs = Math.max(0, endedAt - startedAt)
      const pendingTurns = normalizeTurnChunks(turns).filter(
        (turn) => persistedSignatures.get(turn.id) !== turnSignature(turn)
      )
      return {
        turns: pendingTurns,
        voiceSession: {
          status: 'stopped' as const,
          startedAt,
          endedAt,
          durationMs
        }
      }
    },
    dispose() {
      stopped = true
      clearDeferredTimer()
      deferredCommits.clear()
      notifyPendingWaiters()
    }
  }
}

export function persistRealtimeArchive(archive: RealtimeArchive): OutputFor<'ai.voice.realtime.end'> {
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
