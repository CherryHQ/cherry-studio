import type { RevealUnit } from '@renderer/utils/streamUnits'

export type Settings = Readonly<{
  effect: 'blur' | 'soft' | 'fade'
  unit: RevealUnit
  duration: number
}>

export const chat: Settings = { effect: 'blur', unit: 'word', duration: 400 }
export const writing: Settings = { effect: 'soft', unit: 'phrase', duration: 400 }
export const translation: Settings = { ...chat, unit: 'phrase' }
export const letters: Settings = { ...chat, unit: 'letter' }
export const sourceCode: Settings = { effect: 'fade', unit: 'letter', duration: 150 }
