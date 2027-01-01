import { useEffect, useEffectEvent } from 'react'

import type { CaptionSegment, InterpretationSessionState, InterpretationSnapshot } from '@shared/ai/interpretation'
import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'
import type { UnifiedPreferenceType } from '@shared/data/preference/preferenceTypes'

export const SESSION = 'b2a1c6de-0000-4000-8000-000000000001'
/** In the time zone of the computer, like the names of transcripts. */
export const STARTED_AT = new Date(2026, 11, 31, 9, 5).getTime()
export const CLOCK = { elapsedMs: 0, running: true }

type Phase = InterpretationSessionState['phase']

export function stateOf(phase: Phase, rest: object = {}): InterpretationSessionState {
  return {
    phase,
    sessionId: SESSION,
    startedAt: STARTED_AT,
    engine: { id: 'engine', name: 'Engine', kind: 'local' },
    directions: [{ source: 'en', target: 'zh' }],
    ...rest
  } as InterpretationSessionState
}

export function snapshot(phase: Phase, rest: Omit<Partial<InterpretationSnapshot>, 'state'> & { state?: object } = {}) {
  const { state, ...others } = rest
  return {
    sequence: 1,
    clock: CLOCK,
    segments: [],
    gaps: [],
    ...others,
    state: stateOf(phase, state)
  } as InterpretationSnapshot
}

export function segment(id: string, revision: number, source: string, rest: Partial<CaptionSegment> = {}) {
  return {
    id,
    revision,
    final: false,
    startMs: 0,
    source: { lang: 'en', settled: source, tentative: '' },
    translation: { lang: 'zh', settled: '', tentative: '' },
    ...rest
  } satisfies CaptionSegment
}

/** Stands in for the main process: answers requests and sends events. */
class CaptionIpc {
  readonly requests: [name: string, input: unknown][] = []
  private readonly answers = new Map<string, (input: unknown) => unknown>()
  private readonly listeners = new Map<string, Set<(payload: never) => void>>()

  readonly module = {
    ipcApi: {
      request: async (name: string, input?: unknown) => {
        this.requests.push([name, input])
        return this.answers.get(name)?.(input)
      }
    },
    useIpcOn: (name: string, handler: (payload: never) => void) => {
      const onEvent = useEffectEvent(handler)
      useEffect(() => {
        const listeners = this.listeners.get(name) ?? new Set()
        this.listeners.set(name, listeners)
        const listener = (payload: never) => onEvent(payload)
        listeners.add(listener)
        return () => void listeners.delete(listener)
      }, [name])
    }
  }

  reset() {
    this.requests.length = 0
    this.answers.clear()
    this.listeners.clear()
  }

  answer(name: string, answer: (input: unknown) => unknown) {
    this.answers.set(name, answer)
  }

  emit(name: string, payload: unknown) {
    for (const listener of this.listeners.get(name) ?? []) listener(payload as never)
  }

  requestsTo(name: string) {
    return this.requests.filter(([requested]) => requested === name).map(([, input]) => input)
  }
}

export const captionIpc = new CaptionIpc()

/** The preferences as the main process stores them. */
export const storedPreferences = {
  values: {} as Partial<UnifiedPreferenceType>,
  api: {
    get: async (key: keyof UnifiedPreferenceType) => storedPreferences.read(key),
    set: async (key: keyof UnifiedPreferenceType, value: unknown) => {
      Object.assign(storedPreferences.values, { [key]: value })
      return value
    },
    setMultiple: async (updates: Partial<UnifiedPreferenceType>) => {
      Object.assign(storedPreferences.values, updates)
      return updates
    },
    getMultipleRaw: async (keys: (keyof UnifiedPreferenceType)[]) =>
      Object.fromEntries(keys.map((key) => [key, storedPreferences.read(key)])),
    subscribe: async () => {},
    onChanged: () => () => {}
  },
  read: (key: keyof UnifiedPreferenceType) => storedPreferences.values[key] ?? DefaultPreferences.default[key]
}
