import type { VoiceRealtimePhase } from '@shared/ai/voice'

export type VoiceVisualMode = 'idle' | 'listening' | 'speaking' | 'pulse' | 'muted'

export function voiceVisualMode(phase: VoiceRealtimePhase, muted: boolean): VoiceVisualMode {
  switch (phase) {
    case 'speaking':
      return 'speaking'
    case 'thinking':
    case 'connecting':
    case 'reconnecting':
      return 'pulse'
    case 'interrupted':
    case 'listening':
      return muted ? 'muted' : 'listening'
    default:
      return 'idle'
  }
}

export interface VoiceEnvelopeState {
  level: number
  time: number
}

export function advanceVoiceEnvelope(
  state: VoiceEnvelopeState,
  dtSeconds: number,
  rawLevel: number
): VoiceEnvelopeState {
  const dt = Math.min(0.064, Math.max(0, dtSeconds))
  const target = Number.isFinite(rawLevel) ? Math.max(0, Math.min(1, rawLevel)) : 0
  // Fast attack catches the start of speech; smooth release settles calmly back to baseline.
  const tau = target > state.level ? 0.05 : 0.2
  const level = target + (state.level - target) * Math.exp(-dt / tau)
  return { level, time: (state.time + dt) % 1200 }
}

const NOISE_FLOOR = 0.045

/** Apply a soft noise gate so ambient silence stays calm until real speech arrives. */
export function gateVoiceEnergy(level: number): number {
  if (!Number.isFinite(level) || level <= NOISE_FLOOR) return 0
  return Math.min(1, (level - NOISE_FLOOR) / (1 - NOISE_FLOOR))
}
