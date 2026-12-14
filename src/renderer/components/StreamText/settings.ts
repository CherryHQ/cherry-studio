import { DEFAULT_STREAM_SPEED } from '@renderer/hooks/useSmoothStream'
import type { RevealUnit } from '@renderer/utils/streamUnits'

type Effect = 'blur' | 'rise' | 'soft' | 'decode' | 'pixel'

const streamDefaults = {
  speed: DEFAULT_STREAM_SPEED,
  edge: 18,
  tint: 85,
  colours: 140,
  tail: 7,
  flicker: 55,
  strength: 55,
  width: 8,
  pixel: 3,
  tone: 45,
  particles: 2,
  duration: 400,
  blur: 1.5,
  distance: 2
}

export type Settings = Readonly<typeof streamDefaults & { effect: Effect; unit: RevealUnit }>

function defaults(effect: Effect, unit: RevealUnit = 'letter'): Settings {
  return { ...streamDefaults, effect, unit, duration: effect === 'rise' ? 500 : streamDefaults.duration }
}

export const chat = defaults('blur', 'word')
export const writing = defaults('soft', 'phrase')
export const translation = defaults('blur', 'phrase')
export const technical = defaults('decode')
export const sourceCode = defaults('pixel')
export const letters = defaults('blur')
