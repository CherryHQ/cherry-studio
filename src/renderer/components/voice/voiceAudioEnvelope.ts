import type { VoiceRealtimePhase } from '@shared/ai/voice'

export const VOICE_CLOCK_WRAP_SECONDS = 1200
export const VOICE_MAX_FRAME_DT_SECONDS = 0.064
export const VOICE_LISTENING_IDLE_FLOOR = 0.06

const PRESENCE_TAU_SECONDS = 0.14
const ATTACK_TAU_SECONDS = 0.05
const RELEASE_TAU_SECONDS = 0.185
const PEAK_DECAY_TAU_SECONDS = 0.45

const DB_MIN = -50
const DB_MAX = -6

export interface VoiceEnvelopeState {
  readonly level: number
  readonly peak: number
  readonly presence: number
  readonly time: number
}

export interface VoiceEnvelopeInput {
  readonly dtSeconds: number
  readonly phaseCode: number
  readonly rawLevel: number
  readonly reducedMotion: boolean
}

export function voiceRealtimePhaseToCode(phase: VoiceRealtimePhase): number {
  switch (phase) {
    case 'connecting':
    case 'reconnecting':
      return 1
    case 'listening':
    case 'speaking':
      return 2
    case 'thinking':
    case 'interrupted':
      return 3
    case 'idle':
    case 'closed':
    case 'error':
    default:
      return 0
  }
}

export function advanceVoiceEnvelope(state: VoiceEnvelopeState, input: VoiceEnvelopeInput): VoiceEnvelopeState {
  const dt = Math.min(VOICE_MAX_FRAME_DT_SECONDS, Math.max(0, input.dtSeconds))
  const targetPresence = input.phaseCode === 0 ? 0 : 1
  const clampedRaw = Math.max(0, Math.min(1, Number.isFinite(input.rawLevel) ? input.rawLevel : 0))

  let targetLevel = 0
  if (input.phaseCode === 1) {
    targetLevel = 0.12
  } else if (input.phaseCode === 2) {
    targetLevel = Math.max(VOICE_LISTENING_IDLE_FLOOR, clampedRaw)
  } else if (input.phaseCode === 3) {
    targetLevel = 0.16
  }

  if (input.reducedMotion) {
    const staticLevel = input.phaseCode === 2 ? 0.45 : input.phaseCode === 0 ? 0 : targetLevel
    return {
      level: staticLevel,
      peak: staticLevel,
      presence: targetPresence,
      time: 0
    }
  }

  const presenceFactor = dt > 0 ? 1 - Math.exp(-dt / PRESENCE_TAU_SECONDS) : 0
  const nextPresence = state.presence + (targetPresence - state.presence) * presenceFactor

  const tau = targetLevel > state.level ? ATTACK_TAU_SECONDS : RELEASE_TAU_SECONDS
  const levelFactor = dt > 0 ? 1 - Math.exp(-dt / tau) : 0
  const nextLevel = Math.max(0, Math.min(1, state.level + (targetLevel - state.level) * levelFactor))

  const peakFactor = dt > 0 ? 1 - Math.exp(-dt / PEAK_DECAY_TAU_SECONDS) : 0
  const nextPeak =
    nextLevel >= state.peak ? nextLevel : Math.max(nextLevel, state.peak + (nextLevel - state.peak) * peakFactor)

  const nextTime = input.phaseCode === 0 ? 0 : (state.time + dt) % VOICE_CLOCK_WRAP_SECONDS

  return {
    level: nextLevel,
    peak: nextPeak,
    presence: nextPresence,
    time: nextTime
  }
}

export function computeMonochromeBarScale({
  audioLevel,
  audioPeak,
  count,
  index,
  phaseCode,
  reducedMotion,
  time
}: {
  audioLevel: number
  audioPeak: number
  count: number
  index: number
  phaseCode: number
  reducedMotion: boolean
  time: number
}): number {
  if (phaseCode === 0 || count <= 0) return 0.12

  const denom = Math.max(1, count - 1)
  const norm = index / denom
  const dist = Math.abs(norm - 0.5) * 2
  const bell = Math.exp(-dist * dist * 3.4)

  if (reducedMotion) {
    const staticRaw = phaseCode === 2 ? 0.2 + 0.55 * bell : 0.18 + 0.12 * bell
    return Math.max(0.12, Math.min(1, staticRaw))
  }

  if (phaseCode === 1) {
    const breath = 0.5 + 0.5 * Math.sin(time * 3.2 - dist * 2.2)
    return Math.max(0.12, Math.min(1, 0.14 + 0.18 * bell * breath))
  }

  if (phaseCode === 3) {
    const sweepPos = ((time * 0.72) % 1.4) - 0.2
    const sweep = Math.exp(-Math.pow(norm - sweepPos, 2) * 28)
    return Math.max(0.12, Math.min(1, 0.14 + 0.28 * sweep))
  }

  const waveA = 0.55 + 0.45 * Math.sin(time * 6.4 - dist * 3.8 + index * 0.35)
  const waveB = 0.5 + 0.5 * Math.cos(time * 4.1 + dist * 5.2 - index * 0.22)
  const harmonic = waveA * 0.65 + waveB * 0.35
  const dynamic = 0.14 + bell * (0.12 + 0.74 * audioLevel * harmonic + 0.18 * audioPeak)
  return Math.max(0.12, Math.min(1, dynamic))
}

export function sampleAnalyserLevel(analyser?: AnalyserNode): number {
  if (!analyser || analyser.fftSize <= 0) return 0
  const buffer = new Uint8Array(analyser.fftSize)
  analyser.getByteTimeDomainData(buffer)
  let sumSquares = 0
  for (let index = 0; index < buffer.length; index++) {
    const centered = (buffer[index] - 128) / 128
    sumSquares += centered * centered
  }
  const rms = Math.sqrt(sumSquares / buffer.length)
  if (rms <= 0) return 0
  const db = 20 * Math.log10(rms)
  return Math.max(0, Math.min(1, (db - DB_MIN) / (DB_MAX - DB_MIN)))
}
