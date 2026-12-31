import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { shell, systemPreferences } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle'
import { WindowType } from '@main/core/window/types'
import { CAPTURE_CHUNK_FRAMES } from '@shared/ipc/schemas/interpretation'

import { EN_ZH, installRuntime, ManualEngine, ZH_EN } from '../../__tests__/interpretationHarness'
import { InterpretationSessionService } from '../../InterpretationSessionService'
import { InterpretationMicrophoneService } from '../InterpretationMicrophoneService'
import type { SpeechDetectorFactory } from '../speechDetector'

const CAPTION_WINDOW_ID = 'caption-window'
const OTHER_WINDOW_ID = 'other-window'

function sineChunk(amplitude: number, length = CAPTURE_CHUNK_FRAMES): Float32Array<ArrayBuffer> {
  const chunk = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    chunk[i] = amplitude * Math.sin((2 * Math.PI * 440 * i) / 16_000)
  }
  return chunk
}

describe('InterpretationMicrophoneService', () => {
  let sessions: InterpretationSessionService
  let microphone: InterpretationMicrophoneService
  let engine: ManualEngine
  let runtime: ReturnType<typeof installRuntime>
  let requested: Array<[string, unknown]>
  let states: unknown[]
  let levels: number[]
  let grants: Array<{ webContents: unknown; disposed: boolean }>
  let destroyedListener: ((payload: { id: string }) => void) | undefined
  let captionWindowAlive: boolean
  const captionWebContents = { id: 42, isDestroyed: () => !captionWindowAlive }
  const otherWebContents = { id: 99, isDestroyed: () => false }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
    vi.stubGlobal(
      'process',
      Object.defineProperties(Object.create(process), {
        platform: { value: 'darwin' },
        arch: { value: 'arm64' }
      })
    )
    BaseService.resetInstances()
    MockMainPreferenceServiceUtils.resetMocks()
    vi.mocked(systemPreferences.getMediaAccessStatus).mockReset().mockReturnValue('granted')
    vi.mocked(systemPreferences.askForMediaAccess).mockReset().mockResolvedValue(true)
    vi.mocked(shell.openExternal).mockReset().mockResolvedValue(undefined)

    requested = []
    states = []
    levels = []
    grants = []
    captionWindowAlive = true
    destroyedListener = undefined

    runtime = installRuntime({
      InterpretationSessionService: () => sessions,
      VoiceSessionService: () => ({
        reserveAudio: async () => ({ dispose: () => {} }),
        grantReservedMicrophone: (webContents: unknown) => {
          const entry = { webContents, disposed: false }
          grants.push(entry)
          return {
            dispose: () => {
              entry.disposed = true
            }
          }
        }
      }),
      WindowManager: () => ({
        getWindowType: (id: string) => (id === CAPTION_WINDOW_ID ? WindowType.InterpretationCaption : WindowType.Main),
        getWindow: (id: string) => {
          if (id === CAPTION_WINDOW_ID && captionWindowAlive) {
            return { webContents: captionWebContents, isDestroyed: () => false }
          }
          if (id === OTHER_WINDOW_ID) {
            return { webContents: otherWebContents, isDestroyed: () => false }
          }
          return undefined
        },
        onWindowDestroyedByType: (_type: WindowType, listener: (payload: { id: string }) => void) => {
          destroyedListener = listener
          return {
            dispose: () => {
              destroyedListener = undefined
            }
          }
        }
      }),
      IpcApiService: () => ({
        send: (id: string, name: string, payload: unknown) => {
          if (name === 'ai.interpretation.capture.requested') requested.push([id, payload])
        },
        broadcastToType: vi.fn(),
        broadcast: (name: string, payload: unknown) => {
          if (name === 'ai.interpretation.session_event') runtime.events.push(payload as never)
          if (name === 'ai.interpretation.microphone.state_changed') states.push(payload)
          if (name === 'ai.interpretation.microphone.level') levels.push(payload as number)
        }
      })
    })

    sessions = new InterpretationSessionService()
    await sessions._doInit()
    microphone = new InterpretationMicrophoneService()
    await microphone._doInit()
    engine = new ManualEngine('engine')
    sessions.registerEngine(engine)
  })

  afterEach(async () => {
    await microphone._doStop()
    await sessions._doStop()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const state = () => sessions.getSnapshot().state
  const lastRequest = () => requested.at(-1)?.[1] as { captureId: string; deviceId: string | null } | null | undefined

  async function startRunning() {
    expect(microphone.attach(CAPTION_WINDOW_ID)).toBeNull()
    const started = await sessions.start({ engineId: 'engine', directions: [EN_ZH] })
    if (started.phase === 'idle') throw new Error('Expected active session')
    await vi.advanceTimersByTimeAsync(0)
    expect(state().phase).toBe('running')
    const capture = lastRequest()
    if (!capture) throw new Error('Expected capture request')
    return { sessionId: started.sessionId, captureId: capture.captureId }
  }

  describe('permission', () => {
    it('asks for microphone access while starting before starting the engine', async () => {
      vi.mocked(systemPreferences.getMediaAccessStatus).mockReturnValue('not-determined')
      const answer = Promise.withResolvers<boolean>()
      vi.mocked(systemPreferences.askForMediaAccess).mockReturnValue(answer.promise)

      await sessions.start({ engineId: 'engine', directions: [EN_ZH] })
      expect(state().phase).toBe('starting')
      expect(systemPreferences.askForMediaAccess).toHaveBeenCalledWith('microphone')
      expect(engine.requests).toHaveLength(0)

      vi.mocked(systemPreferences.getMediaAccessStatus).mockReturnValue('granted')
      answer.resolve(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(engine.requests).toHaveLength(1)
      expect(state().phase).toBe('running')
      expect(microphone.getState().permission).toBe('granted')
    })

    it.each(['denied', 'restricted'] as const)(
      'fails with microphone_permission without starting an engine when status is %s',
      async (status) => {
        vi.mocked(systemPreferences.getMediaAccessStatus).mockReturnValue(status)
        await sessions.start({ engineId: 'engine', directions: [EN_ZH] })
        await vi.advanceTimersByTimeAsync(0)

        expect(engine.requests).toHaveLength(0)
        expect(state()).toMatchObject({ phase: 'failed', reason: 'microphone_permission' })
        expect(microphone.getState()).toMatchObject({ permission: status, capture: 'off' })
      }
    )

    it('fails with microphone_permission when permission request is rejected or renderer reports denied', async () => {
      vi.mocked(systemPreferences.getMediaAccessStatus).mockReturnValue('not-determined')
      vi.mocked(systemPreferences.askForMediaAccess).mockResolvedValue(false)
      await sessions.start({ engineId: 'engine', directions: [EN_ZH] })
      await vi.advanceTimersByTimeAsync(0)
      expect(state()).toMatchObject({ phase: 'failed', reason: 'microphone_permission' })
      expect(engine.requests).toHaveLength(0)

      vi.mocked(systemPreferences.getMediaAccessStatus).mockReturnValue('unknown')
      const { captureId } = await startRunning()
      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'denied' } })
      expect(state()).toMatchObject({ phase: 'failed', reason: 'microphone_permission' })
      expect(microphone.getState()).toMatchObject({ permission: 'denied', capture: 'off' })
      expect(grants.at(-1)?.disposed).toBe(true)
    })

    it('opens platform microphone settings and reports unsupported on Linux', async () => {
      await microphone.openSettings()
      expect(shell.openExternal).toHaveBeenCalledWith(
        'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'
      )

      vi.stubGlobal(
        'process',
        Object.defineProperties(Object.create(process), {
          platform: { value: 'linux' }
        })
      )
      await expect(microphone.openSettings()).rejects.toMatchObject({ reason: 'unsupported' })
    })
  })

  describe('capture, authorization, and preferences', () => {
    it('rejects unrelated windows and stale captures', async () => {
      const { captureId } = await startRunning()
      expect(microphone.attach(OTHER_WINDOW_ID)).toBeNull()
      expect(microphone.attach(null)).toBeNull()
      expect(microphone.write(OTHER_WINDOW_ID, { captureId, startFrame: 0, samples: sineChunk(0.1) })).toBe(false)

      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'default-changed' } })
      const nextCaptureId = lastRequest()!.captureId
      expect(nextCaptureId).not.toBe(captureId)
      expect(microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame: 0, samples: sineChunk(0.1) })).toBe(false)
      expect(engine.run.write).not.toHaveBeenCalled()
      expect(grants[0].disposed).toBe(true)
      expect(grants[1].disposed).toBe(false)
    })

    it('broadcasts pre-gain levels, applies gain when enabled, and toggles gain without reopening capture', async () => {
      const { captureId } = await startRunning()
      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'opened', device: 'Room Mic' } })
      expect(microphone.getState()).toMatchObject({ capture: 'on', device: 'Room Mic' })

      const quiet = sineChunk(0.01)
      const requestsBefore = requested.length
      expect(microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame: 0, samples: quiet })).toBe(true)
      expect(levels.at(-1)).toBeGreaterThan(0)
      expect(levels.at(-1)).toBeLessThan(0.1)

      MockMainPreferenceServiceUtils.setPreferenceValue('feature.interpretation.microphone.auto_gain', false)
      expect(microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame: 1_600, samples: quiet })).toBe(true)
      expect(requested).toHaveLength(requestsBefore)
      expect(sessions.getSnapshot().gaps).toEqual([])
      expect(engine.run.write.mock.calls[1][0].samples).toBe(quiet)
    })

    it('switches device immediately with a gap on preference change and follows system default changes', async () => {
      const { captureId } = await startRunning()
      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'opened', device: 'Built-in' } })
      await vi.advanceTimersByTimeAsync(100)
      expect(microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame: 0, samples: sineChunk(0.05) })).toBe(true)

      await vi.advanceTimersByTimeAsync(500)
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.interpretation.microphone.device_id', 'usb-mic')
      const switched = lastRequest()!
      expect(switched.deviceId).toBe('usb-mic')
      expect(switched.captureId).not.toBe(captureId)

      await vi.advanceTimersByTimeAsync(100)
      expect(
        microphone.write(CAPTION_WINDOW_ID, { captureId: switched.captureId, startFrame: 0, samples: sineChunk(0.05) })
      ).toBe(true)
      expect(sessions.getSnapshot().gaps).toEqual([{ fromMs: 100, toMs: 600, reason: 'audio-lost' }])

      // An explicit device ignores default-changed events.
      microphone.report(CAPTION_WINDOW_ID, { captureId: switched.captureId, event: { type: 'default-changed' } })
      expect(lastRequest()!.captureId).toBe(switched.captureId)
    })

    it('streams three hours in fast motion without gaps or growing memory', async () => {
      const { captureId } = await startRunning()
      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'opened', device: 'Mic' } })
      const silence = new Float32Array(CAPTURE_CHUNK_FRAMES)
      let delivered = 0
      engine.run.write.mockImplementation((chunk) => {
        expect(chunk.startFrame).toBe(delivered)
        delivered += chunk.samples.length
      })

      const totalChunks = 108_000 // 3 hours at 100 ms per chunk
      for (let i = 0; i < totalChunks; i++) {
        if (i % 10_000 === 0) vi.advanceTimersByTime(0)
        expect(
          microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame: i * CAPTURE_CHUNK_FRAMES, samples: silence })
        ).toBe(true)
      }
      expect(delivered).toBe(totalChunks * CAPTURE_CHUNK_FRAMES)
      expect(sessions.getSnapshot().gaps).toEqual([])
      expect(states.length).toBeLessThan(10)
    })
  })

  describe('disconnection, stall, unresponsive page, and release', () => {
    it('retries the same device for about three seconds then pauses with microphone-unavailable', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.interpretation.microphone.device_id', 'headset')
      const { captureId } = await startRunning()
      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'opened', device: 'Headset' } })

      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'unavailable' } })
      expect(state().phase).toBe('running')
      expect(grants.at(-1)?.disposed).toBe(true)

      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(500)
        const current = lastRequest()
        if (current) {
          expect(current.deviceId).toBe('headset')
          microphone.report(CAPTION_WINDOW_ID, { captureId: current.captureId, event: { type: 'unavailable' } })
        }
      }

      expect(state()).toMatchObject({ phase: 'paused', reason: 'microphone-unavailable' })
      expect(microphone.getState().capture).toBe('off')
      expect(grants.every((grant) => grant.disposed)).toBe(true)
    })

    it('treats three seconds without audio data as unavailable and recovers when the device returns', async () => {
      const { captureId } = await startRunning()
      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'opened', device: 'Mic' } })
      expect(microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame: 0, samples: sineChunk(0.05) })).toBe(true)

      await vi.advanceTimersByTimeAsync(3_000)
      expect(grants[0].disposed).toBe(true)
      await vi.advanceTimersByTimeAsync(500)
      const retry = lastRequest()!
      expect(retry.captureId).not.toBe(captureId)

      microphone.report(CAPTION_WINDOW_ID, { captureId: retry.captureId, event: { type: 'opened', device: 'Mic' } })
      expect(
        microphone.write(CAPTION_WINDOW_ID, { captureId: retry.captureId, startFrame: 0, samples: sineChunk(0.05) })
      ).toBe(true)
      expect(state().phase).toBe('running')
      expect(sessions.getSnapshot().gaps).toHaveLength(1)
    })

    it('pauses after 15 seconds if the caption window stops answering', async () => {
      await startRunning()
      await vi.advanceTimersByTimeAsync(15_000)
      expect(state()).toMatchObject({ phase: 'paused', reason: 'microphone-unavailable' })
      expect(grants.every((grant) => grant.disposed)).toBe(true)
    })

    it('releases microphone on pause, stop, lock, sleep, and window close without auto-resuming', async () => {
      const { sessionId, captureId } = await startRunning()
      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'opened', device: 'Mic' } })

      sessions.pause(sessionId)
      expect(lastRequest()).toBeNull()
      expect(grants.at(-1)?.disposed).toBe(true)

      sessions.resume(sessionId)
      const afterResume = lastRequest()!
      expect(afterResume.captureId).not.toBe(captureId)

      runtime.power.emit('lock')
      expect(lastRequest()).toBeNull()
      expect(state()).toMatchObject({ phase: 'paused', reason: 'screen-locked' })
      runtime.power.emit('resume')
      expect(state().phase).toBe('paused')
      expect(lastRequest()).toBeNull()

      sessions.resume(sessionId)
      runtime.power.emit('suspend')
      expect(state()).toMatchObject({ phase: 'paused', reason: 'system-sleep' })
      runtime.power.emit('resume')
      expect(state().phase).toBe('paused')

      sessions.resume(sessionId)
      captionWindowAlive = false
      destroyedListener?.({ id: CAPTION_WINDOW_ID })
      expect(grants.every((grant) => grant.disposed)).toBe(true)
      await sessions.stop(sessionId)
    })

    it('keeps the microphone closed while a paused session changes direction', async () => {
      const { sessionId } = await startRunning()
      sessions.pause(sessionId)
      const requestsWhilePaused = requested.length
      const grantsWhilePaused = grants.length
      const ready = Promise.withResolvers<void>()
      engine.run.setDirections = vi.fn(() => ready.promise)

      await sessions.setDirections(sessionId, [ZH_EN])
      expect(state().phase).toBe('switching')
      expect(requested.slice(requestsWhilePaused).filter(([, request]) => request !== null)).toEqual([])
      expect(grants).toHaveLength(grantsWhilePaused)
      expect(microphone.getState().capture).toBe('off')

      ready.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(state()).toMatchObject({ phase: 'paused', reason: 'user' })
      sessions.resume(sessionId)
      expect(lastRequest()).not.toBeNull()
    })

    it.each(['lock', 'suspend'])('releases the microphone at once on %s while the direction changes', async (event) => {
      const { sessionId, captureId } = await startRunning()
      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'opened', device: 'Mic' } })
      engine.run.setDirections = vi.fn(() => new Promise<void>(() => {}))
      await sessions.setDirections(sessionId, [ZH_EN])
      expect(grants.at(-1)?.disposed).toBe(false)

      runtime.power.emit(event)
      expect(state().phase).toBe('switching')
      expect(lastRequest()).toBeNull()
      expect(grants.every((grant) => grant.disposed)).toBe(true)
      expect(microphone.getState().capture).toBe('off')
    })

    it('keeps the gap of a lost device when the session fails before the device returns', async () => {
      const { captureId } = await startRunning()
      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'opened', device: 'Mic' } })
      await vi.advanceTimersByTimeAsync(100)
      microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame: 0, samples: sineChunk(0.05) })
      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'unavailable' } })
      await vi.advanceTimersByTimeAsync(400)

      engine.emit({ type: 'failed', reason: 'engine_failed' })
      expect(state()).toMatchObject({ phase: 'failed', reason: 'engine_failed' })
      expect(sessions.getSnapshot().gaps).toEqual([{ fromMs: 100, toMs: 500, reason: 'audio-lost' }])
    })

    it('begins a new capture with a gap when the page of the caption window loads again', async () => {
      const { captureId } = await startRunning()
      await vi.advanceTimersByTimeAsync(100)
      microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame: 0, samples: sineChunk(0.05) })

      await vi.advanceTimersByTimeAsync(900)
      const reloaded = microphone.attach(CAPTION_WINDOW_ID)
      expect(reloaded?.captureId).not.toBe(captureId)
      expect(reloaded).toEqual(lastRequest())
      expect(microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame: 1_600, samples: sineChunk(0.05) })).toBe(
        false
      )

      await vi.advanceTimersByTimeAsync(200)
      microphone.write(CAPTION_WINDOW_ID, {
        captureId: reloaded!.captureId,
        startFrame: 0,
        samples: sineChunk(0.05)
      })
      expect(engine.run.write.mock.lastCall![0].startFrame).toBe(1_100 * 16)
      expect(sessions.getSnapshot().gaps).toEqual([{ fromMs: 100, toMs: 1_100, reason: 'audio-lost' }])
    })

    it('pauses after a direction switch finishes if the microphone became unavailable mid-switch', async () => {
      const { sessionId, captureId } = await startRunning()
      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'opened', device: 'Mic' } })

      const ready = Promise.withResolvers<void>()
      engine.run.setDirections = vi.fn(() => ready.promise)
      await sessions.setDirections(sessionId, [{ source: 'zh', target: 'en' }])
      expect(state().phase).toBe('switching')

      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'unavailable' } })
      await vi.advanceTimersByTimeAsync(3_500)
      expect(state().phase).toBe('switching')

      ready.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(state()).toMatchObject({ phase: 'paused', reason: 'microphone-unavailable' })
    })
  })

  describe('speech detector plug-in', () => {
    it('reports no listening state without a detector and classifies states using the caller threshold', async () => {
      const { captureId } = await startRunning()
      microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame: 0, samples: sineChunk(0.1) })
      expect(sessions.getSnapshot().listening).toBeUndefined()

      let observedOptions: { threshold: number; sampleRate: number } | undefined
      let nextOutput = { events: [] as Array<{ type: 'speech-start' | 'speech-end' }>, level: 0 }
      const factory: SpeechDetectorFactory = (options) => {
        observedOptions = options
        return {
          process: () => nextOutput,
          reset: () => {}
        }
      }
      const registration = microphone.registerSpeechDetector(factory, 0.35)
      expect(observedOptions).toEqual({ threshold: 0.35, sampleRate: 16_000 })

      nextOutput = { events: [{ type: 'speech-start' }], level: 0.6 }
      microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame: 1_600, samples: sineChunk(0.1) })
      expect(sessions.getSnapshot().listening).toBe('speech')

      nextOutput = { events: [{ type: 'speech-end' }], level: 0.1 }
      microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame: 3_200, samples: sineChunk(0.05) })
      expect(sessions.getSnapshot().listening).toBe('noise')

      nextOutput = { events: [], level: 0.01 }
      microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame: 4_800, samples: sineChunk(0.005) })
      expect(sessions.getSnapshot().listening).toBe('silence')

      nextOutput = { events: [], level: 0 }
      microphone.write(CAPTION_WINDOW_ID, {
        captureId,
        startFrame: 6_400,
        samples: new Float32Array(CAPTURE_CHUNK_FRAMES)
      })
      expect(sessions.getSnapshot().listening).toBe('no-signal')

      registration.dispose()
      const listeningEvents = runtime.events.filter((event) => event.type === 'listening').length
      microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame: 8_000, samples: sineChunk(0.1) })
      expect(runtime.events.filter((event) => event.type === 'listening')).toHaveLength(listeningEvents)
    })
  })
})
