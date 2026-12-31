import { EventEmitter } from 'node:events'

import { defaultServiceInstances } from '@test-mocks/main/application'
import { type Mocked, vi } from 'vitest'

import { application } from '@application'
import { pluginService } from '@data/services/PluginService'
import { builtinPluginState } from '@main/services/plugins/builtinPluginState'
import {
  type CaptionSegment,
  type InterpretationSessionEvent,
  LIVE_INTERPRETER_PLUGIN_ID
} from '@shared/ai/interpretation'

import type {
  InterpretationEngine,
  InterpretationEngineEvent,
  InterpretationEngineRequest,
  InterpretationEngineRun
} from '../engineTypes'

export const ZH_EN = { source: 'zh', target: 'en' }
export const EN_ZH = { source: 'en', target: 'zh' }

/** Flips the plugin's switch the way the settings page does, without a database. */
export function switchPlugin(enabled: boolean) {
  vi.spyOn(pluginService, 'setBuiltinEnabled').mockReturnValue({ enabled, components: {} })
  builtinPluginState.update(LIVE_INTERPRETER_PLUGIN_ID, { kind: 'plugin', enabled })
}

/**
 * Routes `application.get` to the given services and records what windows and the power service would see. The
 * plugin is switched on.
 */
export function installRuntime(services: Record<string, () => unknown>) {
  const events: InterpretationSessionEvent[] = []
  const power = new EventEmitter()
  const sleepHolds = new Set<symbol>()
  const subscribe = (name: string) => (listener: () => void) => {
    power.on(name, listener)
    return { dispose: () => power.removeListener(name, listener) }
  }
  const defaults: Record<string, () => unknown> = {
    IpcApiService: () => ({
      send: vi.fn(),
      broadcastToType: vi.fn(),
      broadcast: (_name: string, event: InterpretationSessionEvent) => events.push(event)
    }),
    PowerService: () => ({
      onSuspend: subscribe('suspend'),
      onResume: subscribe('resume'),
      onLockScreen: subscribe('lock'),
      preventSleep: () => {
        const hold = Symbol()
        sleepHolds.add(hold)
        return { dispose: () => sleepHolds.delete(hold) }
      }
    })
  }
  vi.mocked(application.get).mockImplementation(
    ((name: string) =>
      (services[name] ?? defaults[name])?.() ??
      defaultServiceInstances[name as keyof typeof defaultServiceInstances]) as typeof application.get
  )
  switchPlugin(true)
  return {
    events,
    power,
    sleepHolds,
    phases: () => events.flatMap((event) => (event.type === 'state' ? [event.state.phase] : []))
  }
}

/** Stands in for a real engine: the test decides when it is ready and what it emits. */
export class ManualEngine implements InterpretationEngine {
  info: Awaited<ReturnType<InterpretationEngine['getInfo']>> = {
    name: 'Engine',
    kind: 'local',
    languages: [ZH_EN, EN_ZH],
    offline: true,
    speech: false,
    hotwords: false,
    speakers: false,
    status: 'ready'
  }
  readonly requests: InterpretationEngineRequest[] = []
  readonly run: Mocked<InterpretationEngineRun> = {
    write: vi.fn<InterpretationEngineRun['write']>(),
    pause: vi.fn<InterpretationEngineRun['pause']>(async () => {}),
    resume: vi.fn<InterpretationEngineRun['resume']>(async () => {}),
    stop: vi.fn<InterpretationEngineRun['stop']>(async () => {})
  }
  ready: Promise<void> = Promise.resolve()

  constructor(readonly id: string) {}

  async getInfo() {
    return this.info
  }

  async start(request: InterpretationEngineRequest) {
    this.requests.push(request)
    await this.ready
    return this.run
  }

  emit(event: InterpretationEngineEvent, session = this.requests.length - 1): void {
    this.requests[session].emit(event)
  }
}

export function segment(
  id: string,
  revision: number,
  source: [settled: string, tentative?: string],
  {
    translation = ['', ''],
    ...rest
  }: Partial<Omit<CaptionSegment, 'translation'>> & { translation?: [string, string?] } = {}
): CaptionSegment {
  return {
    id,
    revision,
    final: false,
    startMs: 0,
    ...rest,
    source: { lang: 'en', settled: source[0], tentative: source[1] ?? '' },
    translation: { lang: 'zh', settled: translation[0], tentative: translation[1] ?? '' }
  }
}
