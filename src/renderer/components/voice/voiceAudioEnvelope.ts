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
  peak: number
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
  const peak = level + Math.max(0, state.peak - level) * Math.exp(-dt / 0.45)
  return { level, peak, time: (state.time + dt) % 1200 }
}

export function sampleAnalyserLevel(analyser: AnalyserNode, buffer: Uint8Array<ArrayBuffer>): number {
  analyser.getByteTimeDomainData(buffer)
  let sumSquares = 0
  for (const sample of buffer) sumSquares += ((sample - 128) / 128) ** 2
  const rms = Math.sqrt(sumSquares / buffer.length)
  if (!rms) return 0
  // Map the useful speech range (-50 to -6 dB) onto the normalized 0..1 envelope.
  return Math.max(0, Math.min(1, (20 * Math.log10(rms) + 50) / 44))
}

const NOISE_FLOOR = 0.045

/** Apply a soft noise gate so ambient silence stays calm until real speech arrives. */
export function gateVoiceEnergy(level: number): number {
  if (!Number.isFinite(level) || level <= NOISE_FLOOR) return 0
  return Math.min(1, (level - NOISE_FLOOR) / (1 - NOISE_FLOOR))
}
