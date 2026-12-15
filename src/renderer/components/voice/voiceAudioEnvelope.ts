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
  // Faster attack than release keeps consonants visible without flickering between syllables.
  const tau = target > state.level ? 0.05 : 0.185
  const level = target + (state.level - target) * Math.exp(-dt / tau)
  const peak = level + Math.max(0, state.peak - level) * Math.exp(-dt / 0.45)
  return { level, peak, time: (state.time + dt) % 1200 }
}

export function voiceBarScale(
  mode: VoiceVisualMode,
  { level, peak, time }: VoiceEnvelopeState,
  index: number,
  count: number
): number {
  if (mode === 'muted' || mode === 'idle') return 0.12
  const distance = Math.abs((2 * index) / (count - 1) - 1)
  const bell = Math.exp(-distance * distance * 3.4)
  if (mode === 'pulse') return 0.14 + bell * (0.22 + 0.16 * Math.sin(time * 3.2 - distance * 2.2))

  const speaking = mode === 'speaking'
  const wave = 0.65 + 0.35 * Math.sin(time * 7 - index * 1.6)
  const amplitude = speaking ? 0.28 + level * 0.6 : 0.08 + level * 0.5
  return Math.min(1, 0.14 + (0.24 + 0.76 * bell) * (amplitude * wave + peak * 0.2))
}

export function sampleAnalyserLevel(analyser: AnalyserNode, buffer: Uint8Array<ArrayBuffer>): number {
  analyser.getByteTimeDomainData(buffer)
  let sumSquares = 0
  for (const sample of buffer) sumSquares += ((sample - 128) / 128) ** 2
  const rms = Math.sqrt(sumSquares / buffer.length)
  if (!rms) return 0
  // Map the useful speech range (-50 to -6 dB) onto the bar envelope.
  return Math.max(0, Math.min(1, (20 * Math.log10(rms) + 50) / 44))
}
