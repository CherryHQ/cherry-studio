import type { VoiceRealtimePhase, VoiceRealtimeTurn } from '@shared/ai/voice'

export interface ActiveVoiceCaption {
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly speaking: boolean
}

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/

export function resolveActiveVoiceCaption(input: {
  phase: VoiceRealtimePhase
  assistantTranscript: string
  userTranscript: string
  turns: readonly VoiceRealtimeTurn[]
}): ActiveVoiceCaption | undefined {
  const { phase, assistantTranscript, userTranscript, turns } = input
  if (assistantTranscript) {
    return { role: 'assistant', text: assistantTranscript, speaking: true }
  }
  if (phase === 'speaking') {
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const turn = turns[index]
      if (turn.role === 'assistant' && turn.text) {
        return { role: 'assistant', text: turn.text, speaking: true }
      }
    }
  }
  if (userTranscript) {
    return { role: 'user', text: userTranscript, speaking: false }
  }
  const latestTurn = turns.at(-1)
  if (latestTurn?.text) {
    return { role: latestTurn.role, text: latestTurn.text, speaking: false }
  }
  return undefined
}

export function isSameUtteranceContinuation(
  previous: { role: 'user' | 'assistant'; text: string } | undefined,
  next: { role: 'user' | 'assistant'; text: string }
): boolean {
  if (!previous || previous.role !== next.role || !previous.text) return false
  if (next.text === previous.text || next.text.startsWith(previous.text)) return true
  const anchorLen = Math.min(previous.text.length, 16)
  return anchorLen >= 4 && next.text.startsWith(previous.text.slice(0, anchorLen))
}

export function advanceTranscriptReveal(current: number, chars: readonly string[], dtSeconds: number): number {
  const total = chars.length
  if (current >= total) return total
  const dt = Math.min(0.064, Math.max(0, dtSeconds))
  if (dt <= 0) return current
  const remaining = total - current
  const nextChar = chars[Math.floor(current)] ?? ''
  const isCjk = CJK_CHAR_RE.test(nextChar)
  // Match natural conversational speech cadence while gently catching up on large bursts.
  const baseRate = isCjk ? 7.5 : 22
  const backlogThreshold = isCjk ? 26 : 75
  const catchupRate = Math.max(0, remaining - backlogThreshold) * 0.45
  return Math.min(total, current + (baseRate + catchupRate) * dt)
}
