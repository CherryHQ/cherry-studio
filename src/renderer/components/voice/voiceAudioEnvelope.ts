import type { VoiceRealtimePhase } from '@shared/ai/voice'

export type VoiceVisualMode = 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking' | 'muted'

export function voiceVisualMode(phase: VoiceRealtimePhase, muted: boolean): VoiceVisualMode {
  switch (phase) {
    case 'connecting':
    case 'reconnecting':
      return 'connecting'
    case 'thinking':
      return 'thinking'
    case 'speaking':
      return 'speaking'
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
  // Snappy attack catches speech onset immediately; smooth release settles calmly back to idle.
  const tau = target > state.level ? 0.04 : 0.19
  const level = target + (state.level - target) * Math.exp(-dt / tau)
  return { level, time: (state.time + dt) % 1200 }
}

const NOISE_FLOOR = 0.04

/** Apply a soft noise gate so ambient silence stays calm until real speech arrives. */
export function gateVoiceEnergy(level: number): number {
  if (!Number.isFinite(level) || level <= NOISE_FLOOR) return 0
  return Math.min(1, (level - NOISE_FLOOR) / (1 - NOISE_FLOOR))
}
