import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { shell, systemPreferences } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle'
import { WindowType } from '@main/core/window/types'
import type { InterpretationCaptureRequest, InterpretationSoundSource } from '@shared/ai/interpretation'
import { CAPTURE_CHUNK_FRAMES } from '@shared/ipc/schemas/interpretation'

import { EN_ZH, installRuntime, ManualEngine, ZH_EN } from '../../__tests__/interpretationHarness'
import { InterpretationSessionService } from '../../InterpretationSessionService'
import { InterpretationMicrophoneService } from '../InterpretationMicrophoneService'
import type { SpeechDetector } from '../speechDetector'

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
  let requested: Array<[string, readonly InterpretationCaptureRequest[]]>
  let states: unknown[]
  let levels: number[]
  let grants: Array<{ source: InterpretationSoundSource; webContents: unknown; disposed: boolean }>
  let checks: string[]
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
        arch: { value: 'arm64' },
        getSystemVersion: { value: vi.fn(() => '15.0') }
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
    checks = []
    captionWindowAlive = true
    destroyedListener = undefined

    const grant = (source: InterpretationSoundSource, webContents: unknown) => {
      const entry = { source, webContents, disposed: false }
      grants.push(entry)
      return {
        dispose: () => {
          entry.disposed = true
        }
      }
    }
    runtime = installRuntime({
      InterpretationSessionService: () => sessions,
      VoiceSessionService: () => ({
        reserveAudio: async () => ({ dispose: () => {} }),
        grantReservedMicrophone: (webContents: unknown) => grant('microphone', webContents),
        grantReservedSystemSound: (webContents: unknown) => grant('system', webContents)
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
          if (name === 'ai.interpretation.capture.requested')
            requested.push([id, payload as readonly InterpretationCaptureRequest[]])
          if (name === 'ai.interpretation.system_sound.check_requested')
            checks.push((payload as { checkId: string }).checkId)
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
  const lastRequest = () => requested.at(-1)?.[1][0]

  function currentSessionId() {
    const current = state()
    if (current.phase === 'idle') throw new Error('Expected active session')
    return current.sessionId
  }

  async function startRunning() {
    expect(microphone.attach(CAPTION_WINDOW_ID)).toEqual([])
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
      expect(microphone.attach(OTHER_WINDOW_ID)).toEqual([])
      expect(microphone.attach(null)).toEqual([])
      expect(
        microphone.write(OTHER_WINDOW_ID, { captureId, startFrame: 0, capturedAt: Date.now(), samples: sineChunk(0.1) })
      ).toBe(false)

      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'default-changed' } })
      const nextCaptureId = lastRequest()!.captureId
      expect(nextCaptureId).not.toBe(captureId)
      expect(
        microphone.write(CAPTION_WINDOW_ID, {
          captureId,
          startFrame: 0,
          capturedAt: Date.now(),
          samples: sineChunk(0.1)
        })
      ).toBe(false)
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
      expect(
        microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame: 0, capturedAt: Date.now(), samples: quiet })
      ).toBe(true)
      expect(levels.at(-1)).toBeGreaterThan(0)
      expect(levels.at(-1)).toBeLessThan(0.1)

      MockMainPreferenceServiceUtils.setPreferenceValue('feature.interpretation.microphone.auto_gain', false)
      expect(
        microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame: 1_600, capturedAt: Date.now(), samples: quiet })
      ).toBe(true)
      expect(requested).toHaveLength(requestsBefore)
      expect(sessions.getSnapshot().gaps).toEqual([])
      expect(engine.run.write.mock.calls[1][0].samples).toBe(quiet)
    })

    it('keeps the gain of the same microphone, and does not carry it over to another one with the same name', async () => {
      const { captureId } = await startRunning()
      microphone.report(CAPTION_WINDOW_ID, {
        captureId,
        event: { type: 'opened', device: 'USB Mic', deviceId: 'first' }
      })
      const peakOf = (samples: Float32Array) => samples.reduce((peak, sample) => Math.max(peak, Math.abs(sample)), 0)
      const lastPeak = () => peakOf(engine.run.write.mock.lastCall![0].samples)
      const faint = sineChunk(0.0005)
      microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame: 0, capturedAt: Date.now(), samples: faint })
      for (let i = 1; i <= 10; i++) {
        microphone.write(CAPTION_WINDOW_ID, {
          captureId,
          startFrame: i * 1_600,
          capturedAt: Date.now(),
          samples: sineChunk(0.01)
        })
      }
      expect(lastPeak()).toBeGreaterThan(0.03)

      microphone.report(CAPTION_WINDOW_ID, {
        captureId,
        event: { type: 'opened', device: 'USB Mic', deviceId: 'first' }
      })
      microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame: 17_600, capturedAt: Date.now(), samples: faint })
      expect(lastPeak()).toBeGreaterThan(0.001)

      MockMainPreferenceServiceUtils.setPreferenceValue('feature.interpretation.microphone.device_id', 'usb-mic')
      const next = lastRequest()!.captureId
      microphone.report(CAPTION_WINDOW_ID, {
        captureId: next,
        event: { type: 'opened', device: 'USB Mic', deviceId: 'second' }
      })
      microphone.write(CAPTION_WINDOW_ID, { captureId: next, startFrame: 0, capturedAt: Date.now(), samples: faint })
      expect(lastPeak()).toBeLessThan(0.001)
    })

    it('switches device immediately with a gap on preference change and follows system default changes', async () => {
      const { captureId } = await startRunning()
      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'opened', device: 'Built-in' } })
      await vi.advanceTimersByTimeAsync(100)
      expect(
        microphone.write(CAPTION_WINDOW_ID, {
          captureId,
          startFrame: 0,
          capturedAt: Date.now(),
          samples: sineChunk(0.05)
        })
      ).toBe(true)

      await vi.advanceTimersByTimeAsync(500)
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.interpretation.microphone.device_id', 'usb-mic')
      const switched = lastRequest()!
      expect(switched.deviceId).toBe('usb-mic')
      expect(switched.captureId).not.toBe(captureId)

      await vi.advanceTimersByTimeAsync(100)
      expect(
        microphone.write(CAPTION_WINDOW_ID, {
          captureId: switched.captureId,
          startFrame: 0,
          capturedAt: Date.now(),
          samples: sineChunk(0.05)
        })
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
          microphone.write(CAPTION_WINDOW_ID, {
            captureId,
            startFrame: i * CAPTURE_CHUNK_FRAMES,
            capturedAt: Date.now(),
            samples: silence
          })
        ).toBe(true)
      }
      expect(delivered).toBe(totalChunks * CAPTURE_CHUNK_FRAMES)
      expect(sessions.getSnapshot().gaps).toEqual([])
      expect(states.length).toBeLessThan(10)
    })
  })

  describe('system sound', () => {
    const CHUNK_MS = 100
    /** Chunks sent so far, by capture. */
    const sent = new Map<string, number>()
    const requestOf = (source: InterpretationSoundSource) =>
      requested.at(-1)?.[1].find((request) => request.source === source)

    function opened(source: InterpretationSoundSource) {
      const { captureId } = requestOf(source)!
      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'opened', device: source } })
      return captureId
    }

    function play(captureId: string, amplitude: number) {
      const index = sent.get(captureId) ?? 0
      sent.set(captureId, index + 1)
      const samples = amplitude === 0 ? new Float32Array(1_600) : sineChunk(amplitude, 1_600)
      return microphone.write(CAPTION_WINDOW_ID, {
        captureId,
        startFrame: index * 1_600,
        capturedAt: Date.now(),
        samples
      })
    }

    /** Lets time pass while the given captures deliver. */
    async function playFor(ms: number, captures: Record<string, number>) {
      for (let passed = 0; passed < ms; passed += CHUNK_MS) {
        await vi.advanceTimersByTimeAsync(CHUNK_MS)
        for (const [captureId, amplitude] of Object.entries(captures)) play(captureId, amplitude)
      }
    }

    async function start(choice: 'system' | 'both', allowed = true) {
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.interpretation.audio_source', choice)
      microphone.attach(CAPTION_WINDOW_ID)
      await sessions.start({ engineId: 'engine', directions: [EN_ZH] })
      await vi.advanceTimersByTimeAsync(0)
      const checkId = checks.at(-1)
      if (checkId) microphone.finishSystemSoundCheck(CAPTION_WINDOW_ID, { checkId, allowed, ownSoundExcluded: true })
      await vi.advanceTimersByTimeAsync(0)
    }

    async function startBoth() {
      await start('both')
      return { mic: opened('microphone'), call: opened('system') }
    }

    it('asks for permission while starting, and the engine waits for the answer', async () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.interpretation.audio_source', 'system')
      await sessions.start({ engineId: 'engine', directions: [EN_ZH] })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(checks).toEqual([])

      // The window may be ready later than the session.
      microphone.attach(CAPTION_WINDOW_ID)
      expect(checks).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(state().phase).toBe('starting')
      expect(engine.requests).toHaveLength(0)
      expect(requested.flatMap(([, requests]) => requests)).toEqual([])

      microphone.finishSystemSoundCheck(OTHER_WINDOW_ID, { checkId: checks[0], allowed: true, ownSoundExcluded: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(state().phase).toBe('starting')
      microphone.finishSystemSoundCheck(CAPTION_WINDOW_ID, {
        checkId: checks[0],
        allowed: true,
        ownSoundExcluded: true
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(state().phase).toBe('running')
      expect(microphone.getSystemSoundState().permission).toBe('granted')
      expect(grants.map(({ disposed }) => disposed)).toEqual([true, false])
    })

    it('fails with its own reason when it is refused, when nobody answers, and where there is no system sound', async () => {
      await start('both', false)
      expect(state()).toMatchObject({ phase: 'failed', reason: 'system_sound_permission' })
      expect(microphone.getSystemSoundState().permission).toBe('denied')

      await sessions.start({ engineId: 'engine', directions: [EN_ZH] })
      await vi.advanceTimersByTimeAsync(75_000)
      expect(state()).toMatchObject({ phase: 'failed', reason: 'system_sound_permission' })
      expect(grants.every(({ disposed }) => disposed)).toBe(true)

      vi.mocked(process.getSystemVersion).mockReturnValue('14.1')
      await sessions.start({ engineId: 'engine', directions: [EN_ZH] })
      await vi.advanceTimersByTimeAsync(0)
      expect(state()).toMatchObject({ phase: 'failed', reason: 'system_sound_unsupported' })
      expect(engine.requests).toHaveLength(0)
    })

    it('never asks for or opens the microphone when only the computer is chosen', async () => {
      vi.mocked(systemPreferences.getMediaAccessStatus).mockReturnValue('not-determined')
      await start('system')
      const call = opened('system')
      await playFor(1_000, { [call]: 0.1 })
      expect(engine.run.write).toHaveBeenCalledTimes(10)
      expect(systemPreferences.askForMediaAccess).not.toHaveBeenCalled()
      expect(grants.filter(({ source }) => source === 'microphone')).toEqual([])
      expect(microphone.getState().capture).toBe('off')
    })

    it('calls a computer that plays nothing silent, not a microphone without signal', async () => {
      const detector: SpeechDetector = { push: () => {}, reading: { speaking: false } }
      microphone.connectSpeechDetector(detector)
      await start('system')
      await playFor(1_000, { [opened('system')]: 0 })
      expect(sessions.getSnapshot().listening).toBe('silence')
    })

    it('mixes both into one continuous stream and raises a quiet voice beside a loud call', async () => {
      const { mic, call } = await startBoth()
      await playFor(5_000, { [mic]: 0.01, [call]: 0 })
      const voiceAlone = Math.max(...engine.run.write.mock.lastCall![0].samples)
      expect(voiceAlone).toBeGreaterThan(0.03)

      const callFrom = engine.run.write.mock.calls.length
      await playFor(5_000, { [mic]: 0.01, [call]: 0.5 })
      for (const [{ samples }] of engine.run.write.mock.calls.slice(callFrom + 1)) {
        expect(Math.max(...samples)).toBeGreaterThan(0.3)
      }
      await playFor(500, { [mic]: 0.01, [call]: 0 })
      const voiceAfterCall = Math.max(...engine.run.write.mock.lastCall![0].samples)
      expect(voiceAfterCall).toBeGreaterThanOrEqual(voiceAlone * 0.9)

      let next = 0
      for (const [{ startFrame, samples }] of engine.run.write.mock.calls) {
        expect(startFrame).toBe(next)
        next += samples.length
      }
      expect(next).toBe(105 * 1_600)
      expect(sessions.getSnapshot().gaps).toEqual([])
    })

    it.each([
      ['system', 'microphone'],
      ['microphone', 'system']
    ] as const)('goes on without %s, says so, and opens it again by itself', async (lost, kept) => {
      const captures = await startBoth()
      const keptId = kept === 'system' ? captures.call : captures.mic
      const lostId = lost === 'system' ? captures.call : captures.mic
      const statusOf = (source: InterpretationSoundSource) =>
        (source === 'system' ? microphone.getSystemSoundState() : microphone.getState()).capture
      await playFor(1_000, { [keptId]: 0.1, [lostId]: 0.1 })

      microphone.report(CAPTION_WINDOW_ID, { captureId: lostId, event: { type: 'unavailable' } })
      const before = engine.run.write.mock.calls.length
      await playFor(300, { [keptId]: 0.1 })
      expect(engine.run.write.mock.calls.length - before).toBe(3)
      for (let i = 0; i < 12; i++) {
        await playFor(500, { [keptId]: 0.1 })
        const again = requestOf(lost)
        if (again) microphone.report(CAPTION_WINDOW_ID, { captureId: again.captureId, event: { type: 'unavailable' } })
      }
      expect(state().phase).toBe('running')
      expect(statusOf(lost)).toBe('lost')
      expect(statusOf(kept)).toBe('on')
      expect(requestOf(kept)!.captureId).toBe(keptId)
      expect(sessions.getSnapshot().gaps).toEqual([])

      while (!requestOf(lost)) await playFor(100, { [keptId]: 0.1 })
      const back = opened(lost)
      // Open is not yet heard.
      expect(statusOf(lost)).toBe('lost')
      await playFor(500, { [keptId]: 0.1, [back]: 0.1 })
      expect(statusOf(lost)).toBe('on')
      expect(sessions.getSnapshot().gaps).toEqual([
        { fromMs: 1_000, toMs: expect.any(Number), reason: 'audio-lost', missing: lost }
      ])

      let next = 0
      for (const [{ startFrame, samples }] of engine.run.write.mock.calls) {
        expect(startFrame).toBe(next)
        next += samples.length
      }
    })

    it('goes on with the microphone when system sound is refused in the middle', async () => {
      const { mic, call } = await startBoth()
      microphone.report(CAPTION_WINDOW_ID, { captureId: call, event: { type: 'denied' } })
      await playFor(1_000, { [mic]: 0.1 })
      expect(state().phase).toBe('running')
      expect(microphone.getSystemSoundState()).toMatchObject({ permission: 'denied', capture: 'lost' })
    })

    it('reports all of the time in which neither is left while the direction changes', async () => {
      const { mic, call } = await startBoth()
      await playFor(1_000, { [mic]: 0.1, [call]: 0.1 })
      const ready = Promise.withResolvers<void>()
      engine.run.setDirections = vi.fn(() => ready.promise)
      await sessions.setDirections(currentSessionId(), [ZH_EN])
      for (const captureId of [mic, call])
        microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'unavailable' } })
      await vi.advanceTimersByTimeAsync(4_000)
      expect(state().phase).toBe('switching')
      expect(microphone.getState().capture).toBe('off')

      ready.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(state()).toMatchObject({ phase: 'paused', reason: 'sound-unavailable' })
      expect(sessions.getSnapshot().gaps).toEqual([
        { fromMs: 1_000, toMs: 5_000, reason: 'audio-lost', missing: 'microphone' },
        { fromMs: 1_000, toMs: 5_000, reason: 'audio-lost', missing: 'system' }
      ])
    })

    it('reports for each source what nobody heard of it when the session is paused', async () => {
      const { mic, call } = await startBoth()
      await playFor(1_000, { [mic]: 0.1, [call]: 0.1 })
      // The call is behind, so the mix waits with 300 ms of the microphone.
      await playFor(300, { [mic]: 0.1 })
      sessions.pause(currentSessionId())
      expect(sessions.getSnapshot().gaps).toEqual([
        { fromMs: 1_000, toMs: 1_300, reason: 'audio-lost', missing: 'microphone' }
      ])
      microphone.report(CAPTION_WINDOW_ID, { captureId: mic, event: { type: 'closed', frames: 13 * 1_600 } })
      microphone.report(CAPTION_WINDOW_ID, { captureId: call, event: { type: 'closed', frames: 12 * 1_600 } })
      expect(sessions.getSnapshot().gaps).toEqual([
        { fromMs: 1_000, toMs: 1_300, reason: 'audio-lost', missing: 'microphone' },
        { fromMs: 1_000, toMs: 1_200, reason: 'audio-lost', missing: 'system' }
      ])
    })

    it('pauses only when neither is left', async () => {
      const { mic, call } = await startBoth()
      await playFor(1_000, { [mic]: 0.1, [call]: 0.1 })
      microphone.report(CAPTION_WINDOW_ID, { captureId: call, event: { type: 'unavailable' } })
      for (let i = 0; i < 8; i++) {
        await playFor(500, { [mic]: 0.1 })
        const again = requestOf('system')
        if (again) microphone.report(CAPTION_WINDOW_ID, { captureId: again.captureId, event: { type: 'unavailable' } })
      }
      expect(state().phase).toBe('running')

      microphone.report(CAPTION_WINDOW_ID, { captureId: mic, event: { type: 'unavailable' } })
      for (let i = 0; i < 7 && state().phase === 'running'; i++) {
        await vi.advanceTimersByTimeAsync(500)
        for (const { captureId } of requested.at(-1)![1])
          microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'unavailable' } })
      }
      expect(state()).toMatchObject({ phase: 'paused', reason: 'sound-unavailable' })
      expect(grants.every(({ disposed }) => disposed)).toBe(true)
      expect(new Set(sessions.getSnapshot().gaps.map(({ missing }) => missing))).toEqual(
        new Set(['microphone', 'system'])
      )
    })

    it('says that own sound is left out only after an opened source said so, also where nobody has to be asked', async () => {
      const ownSound = () => microphone.getSystemSoundState().ownSound
      expect(ownSound()).toBe('unknown')
      await start('system')
      expect(ownSound()).toBe('excluded')

      const open = (ownSoundExcluded?: boolean) =>
        microphone.report(CAPTION_WINDOW_ID, {
          captureId: requestOf('system')!.captureId,
          event: { type: 'opened', device: 'system', ownSoundExcluded }
        })
      open(true)
      expect(ownSound()).toBe('excluded')
      open(false)
      expect(ownSound()).toBe('included')
      open(true)
      open()
      expect(ownSound()).toBe('included')
    })

    describe('on Windows, which never asks', () => {
      const permission = () => microphone.getSystemSoundState().permission

      beforeEach(async () => {
        await microphone._doStop()
        vi.stubGlobal('process', Object.defineProperties(Object.create(process), { platform: { value: 'win32' } }))
        BaseService.resetInstances()
        microphone = new InterpretationMicrophoneService()
        await microphone._doInit()
      })

      it('checks once as well, and starts even if nothing can be opened', async () => {
        expect(microphone.getSystemSoundState()).toMatchObject({ permission: 'granted', ownSound: 'unknown' })
        await start('system', false)
        expect(checks).toHaveLength(1)
        expect(state().phase).toBe('running')
        expect(microphone.getSystemSoundState()).toMatchObject({ permission: 'unknown', ownSound: 'unknown' })

        opened('system')
        expect(permission()).toBe('granted')
      })

      it('does not go on saying that system sound is allowed after a check on a settings page failed', async () => {
        const check = async (allowed: boolean) => {
          const { checkId } = await microphone.beginSystemSoundCheck(OTHER_WINDOW_ID)
          const answer = { checkId, allowed, ownSoundExcluded: allowed }
          return microphone.finishSystemSoundCheck(OTHER_WINDOW_ID, answer).permission
        }
        expect(await check(false)).toBe('unknown')
        expect(await check(true)).toBe('granted')
      })

      it('pauses as for a lost device, instead of blaming a permission, when it cannot be opened', async () => {
        await start('system')
        for (let attempt = 0; attempt < 10 && state().phase === 'running'; attempt++) {
          const captureId = requestOf('system')?.captureId
          if (captureId) microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'denied' } })
          await vi.advanceTimersByTimeAsync(500)
        }
        expect(state()).toMatchObject({ phase: 'paused', reason: 'system-sound-unavailable' })
        expect(permission()).toBe('unknown')
      })
    })

    it('applies another choice from the next session on', async () => {
      const { captureId } = await startRunning()
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.interpretation.audio_source', 'both')
      await vi.advanceTimersByTimeAsync(100)
      expect(requested.at(-1)![1]).toEqual([{ captureId, source: 'microphone', deviceId: null }])
    })

    it('lets a settings page check the permission, one window at a time', async () => {
      const check = await microphone.beginSystemSoundCheck(OTHER_WINDOW_ID)
      expect(grants.at(-1)).toMatchObject({ source: 'system', webContents: otherWebContents, disposed: false })
      await expect(microphone.beginSystemSoundCheck(OTHER_WINDOW_ID)).rejects.toMatchObject({ reason: 'busy' })
      expect(
        microphone.finishSystemSoundCheck(OTHER_WINDOW_ID, {
          checkId: check.checkId,
          allowed: true,
          ownSoundExcluded: true
        }).permission
      ).toBe('granted')
      expect(grants.at(-1)!.disposed).toBe(true)
    })

    describe('beside translations that are read aloud', () => {
      /** Session time in which the microphone hears the voice. */
      let reading: { fromMs: number; toMs: number }
      let speaking: boolean
      let heard: [untilMs: number, speaking: boolean][]
      const peak = ([{ samples }]: [{ samples: Float32Array }, ...unknown[]]) => Math.max(...samples)
      const reported = () => runtime.events.flatMap((event) => (event.type === 'listening' ? [event.listening] : []))

      beforeEach(() => {
        reading = { fromMs: Infinity, toMs: Infinity }
        speaking = false
        heard = []
        microphone.connectOwnVoice({
          silence: (chunk) => {
            const from = Math.max(0, reading.fromMs * 16 - chunk.startFrame)
            const to = Math.min(chunk.samples.length, reading.toMs * 16 - chunk.startFrame)
            return from < to ? { ...chunk, samples: chunk.samples.slice().fill(0, from, to) } : chunk
          },
          heard: (untilMs, someoneSpeaks) => heard.push([untilMs, someoneSpeaks])
        })
        microphone.connectSpeechDetector({
          push: () => {},
          get reading() {
            return { speaking }
          }
        })
      })

      it('silences the microphone before its gain, and only the microphone', async () => {
        const { mic, call } = await startBoth()
        await playFor(5_000, { [mic]: 0.01, [call]: 0 })
        const quietVoice = peak(engine.run.write.mock.lastCall!)

        reading = { fromMs: 5_000, toMs: 9_000 }
        await playFor(2_000, { [mic]: 0.6, [call]: 0 })
        expect(engine.run.write.mock.calls.slice(50).map(peak)).toEqual(Array(20).fill(0))
        await playFor(2_000, { [mic]: 0.6, [call]: 0.5 })
        expect(Math.min(...engine.run.write.mock.calls.slice(71).map(peak))).toBeGreaterThan(0.3)

        await playFor(200, { [mic]: 0.01, [call]: 0 })
        expect(peak(engine.run.write.mock.lastCall!)).toBeGreaterThanOrEqual(quietVoice * 0.9)
        expect(sessions.getSnapshot().gaps).toEqual([])
      })

      it('does not raise the hum of a quiet room after a reading', async () => {
        const { captureId } = await startRunning()
        // Begins and ends in the middle of a chunk.
        reading = { fromMs: 3_050, toMs: 5_050 }
        await playFor(8_000, { [captureId]: 0.001 })
        expect(peak(engine.run.write.mock.lastCall!)).toBeLessThan(0.002)
      })

      it('never calls a silenced microphone one without signal, also while the computer plays nothing', async () => {
        const { mic, call } = await startBoth()
        await playFor(1_000, { [mic]: 0.05, [call]: 0 })
        reading = { fromMs: 1_000, toMs: 2_000 }
        await playFor(1_000, { [mic]: 0.6, [call]: 0 })
        await playFor(500, { [mic]: 0.05, [call]: 0 })
        expect(reported()).toEqual(['noise', 'silence', 'noise'])
        // The microphone itself can still die.
        await playFor(500, { [mic]: 0, [call]: 0 })
        expect(sessions.getSnapshot().listening).toBe('no-signal')
      })

      it('says nothing new about the room while the only source is silenced', async () => {
        const { captureId } = await startRunning()
        await playFor(1_000, { [captureId]: 0.05 })
        reading = { fromMs: 1_000, toMs: 2_000 }
        await playFor(1_000, { [captureId]: 0.6 })
        expect(reported()).toEqual(['noise'])
        expect(levels.slice(10)).toEqual(Array(10).fill(0))
      })

      it('tells the voice whether someone speaks in the mix, also during a reading', async () => {
        const { mic, call } = await startBoth()
        await playFor(200, { [mic]: 0.05, [call]: 0 })
        speaking = true
        reading = { fromMs: 200, toMs: 400 }
        await playFor(200, { [mic]: 0.6, [call]: 0.1 })
        expect(heard).toEqual([
          [100, false],
          [200, false],
          [300, true],
          [400, true]
        ])
      })

      describe('when a reading cuts off somebody', () => {
        const gaps = () => sessions.getSnapshot().gaps
        const missed = (fromMs: number, toMs: number) => ({
          fromMs,
          toMs,
          reason: 'reading-aloud',
          missing: 'microphone'
        })

        it('reports what the room said during each reading, until somebody there has paused', async () => {
          const { mic, call } = await startBoth()
          speaking = true
          await playFor(2_000, { [mic]: 0.3, [call]: 0 })
          // The detector hears silence then, and needs a moment until it hears the voice again.
          speaking = false
          reading = { fromMs: 2_000, toMs: 5_000 }
          await playFor(3_500, { [mic]: 0.3, [call]: 0 })
          expect(gaps()).toEqual([missed(2_000, 5_000)])

          reading = { fromMs: 5_500, toMs: 7_000 }
          await playFor(1_600, { [mic]: 0.3, [call]: 0 })
          expect(gaps().slice(1)).toEqual([missed(5_500, 7_000)])

          await playFor(1_000, { [mic]: 0.001, [call]: 0 })
          reading = { fromMs: 8_100, toMs: 9_000 }
          await playFor(1_000, { [mic]: 0.3, [call]: 0 })
          expect(gaps()).toHaveLength(2)
        })

        it('does not take a call that loudspeakers bring into the room for somebody there', async () => {
          const { mic, call } = await startBoth()
          speaking = true
          await playFor(4_000, { [mic]: 0.1, [call]: 0.5 })
          // The detector stays at speech for a moment, and so does the echo.
          await playFor(700, { [mic]: 0.01, [call]: 0 })
          await playFor(300, { [mic]: 0.1, [call]: 0.5 })
          reading = { fromMs: 5_000, toMs: 8_000 }
          await playFor(3_500, { [mic]: 0.1, [call]: 0.5 })
          expect(gaps()).toEqual([])
        })

        it('remembers who spoke alone when the call joins in', async () => {
          const { mic, call } = await startBoth()
          speaking = true
          await playFor(1_500, { [mic]: 0.3, [call]: 0 })
          await playFor(1_500, { [mic]: 0.3, [call]: 0.5 })
          reading = { fromMs: 3_000, toMs: 5_000 }
          await playFor(2_500, { [mic]: 0.3, [call]: 0.5 })
          expect(gaps()).toEqual([missed(3_000, 5_000)])
        })

        it('reports it also when the session stops before the microphone is heard again', async () => {
          const { mic, call } = await startBoth()
          speaking = true
          await playFor(2_000, { [mic]: 0.3, [call]: 0 })
          reading = { fromMs: 2_000, toMs: Infinity }
          await playFor(1_500, { [mic]: 0.3, [call]: 0 })
          expect(gaps()).toEqual([])
          await sessions.stop(currentSessionId())
          expect(gaps()).toEqual([missed(2_000, 3_500)])
        })
      })

      it('names the sources, and says that own sound is left out only when that is known', async () => {
        const sources = () => microphone.getSources(currentSessionId())
        const { call } = await startBoth()
        const answer = (ownSoundExcluded?: boolean) =>
          microphone.report(CAPTION_WINDOW_ID, {
            captureId: call,
            event: { type: 'opened', device: 'system', ownSoundExcluded }
          })
        answer(true)
        expect(sources()).toEqual([{ kind: 'microphone' }, { kind: 'system-sound', ownSoundLeftOut: true }])
        answer()
        expect(sources()).toEqual([{ kind: 'microphone' }, { kind: 'system-sound', ownSoundLeftOut: false }])
        expect(microphone.getSources('another session')).toEqual([])
      })

      it('counts own sound as heard while nothing is known about it', async () => {
        await microphone._doStop()
        vi.stubGlobal('process', Object.defineProperties(Object.create(process), { platform: { value: 'win32' } }))
        BaseService.resetInstances()
        microphone = new InterpretationMicrophoneService()
        await microphone._doInit()
        await start('system', false)
        expect(microphone.getSystemSoundState().ownSound).toBe('unknown')
        expect(microphone.getSources(currentSessionId())).toEqual([{ kind: 'system-sound', ownSoundLeftOut: false }])
      })
    })
  })

  describe('engines without use for sound', () => {
    it.each(['scripted-local', 'scripted-cloud', 'scripted-failure'])(
      'never asks for or opens the microphone with %s',
      async (engineId) => {
        vi.mocked(systemPreferences.getMediaAccessStatus).mockReturnValue('not-determined')
        expect(microphone.attach(CAPTION_WINDOW_ID)).toEqual([])
        const started = await sessions.start({ engineId, directions: [ZH_EN] })
        if (started.phase === 'idle') throw new Error('Expected active session')
        await vi.advanceTimersByTimeAsync(1_000)
        expect(state().phase).toBe('running')

        sessions.pause(started.sessionId)
        sessions.resume(started.sessionId)
        await sessions.setDirections(started.sessionId, [EN_ZH])
        await vi.advanceTimersByTimeAsync(5_000)

        expect(state().phase).not.toBe('paused')
        expect(systemPreferences.askForMediaAccess).not.toHaveBeenCalled()
        expect(requested.filter(([, requests]) => requests.length > 0)).toEqual([])
        expect(microphone.attach(CAPTION_WINDOW_ID)).toEqual([])
        expect(grants).toEqual([])
        expect(microphone.getState().capture).toBe('off')
      }
    )

    it('opens the microphone again for the next engine that needs it', async () => {
      const started = await sessions.start({ engineId: 'scripted-local', directions: [ZH_EN] })
      if (started.phase === 'idle') throw new Error('Expected active session')
      await vi.advanceTimersByTimeAsync(1_000)
      const stopped = sessions.stop(started.sessionId)
      await vi.advanceTimersByTimeAsync(5_000)
      await stopped

      await startRunning()
      expect(grants).toHaveLength(1)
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
      expect(
        microphone.write(CAPTION_WINDOW_ID, {
          captureId,
          startFrame: 0,
          capturedAt: Date.now(),
          samples: sineChunk(0.05)
        })
      ).toBe(true)

      await vi.advanceTimersByTimeAsync(3_000)
      expect(grants[0].disposed).toBe(true)
      await vi.advanceTimersByTimeAsync(500)
      const retry = lastRequest()!
      expect(retry.captureId).not.toBe(captureId)

      microphone.report(CAPTION_WINDOW_ID, { captureId: retry.captureId, event: { type: 'opened', device: 'Mic' } })
      expect(
        microphone.write(CAPTION_WINDOW_ID, {
          captureId: retry.captureId,
          startFrame: 0,
          capturedAt: Date.now(),
          samples: sineChunk(0.05)
        })
      ).toBe(true)
      expect(state().phase).toBe('running')
      expect(sessions.getSnapshot().gaps).toHaveLength(1)
    })

    it('counts the time in which the open device had delivered nothing as lost', async () => {
      const { captureId } = await startRunning()
      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'opened', device: 'Mic' } })
      for (let i = 0; i < 50; i++) {
        await vi.advanceTimersByTimeAsync(100)
        microphone.write(CAPTION_WINDOW_ID, {
          captureId,
          startFrame: i * 1_600,
          capturedAt: Date.now(),
          samples: sineChunk(0.05)
        })
      }
      microphone.report(CAPTION_WINDOW_ID, {
        captureId,
        event: { type: 'unavailable', quietSince: Date.now() - 3_000 }
      })

      await vi.advanceTimersByTimeAsync(600)
      const retry = lastRequest()!
      microphone.write(CAPTION_WINDOW_ID, {
        captureId: retry.captureId,
        startFrame: 0,
        capturedAt: Date.now(),
        samples: sineChunk(0.05)
      })
      expect(sessions.getSnapshot().gaps).toEqual([{ fromMs: 2_000, toMs: 5_500, reason: 'audio-lost' }])
      expect(engine.run.write.mock.lastCall![0].startFrame).toBe(5_500 * 16)
    })

    it('places the first audio where it was captured, however long it waited', async () => {
      const { captureId } = await startRunning()
      const startedAt = Date.now()
      await vi.advanceTimersByTimeAsync(1_500)
      for (let i = 0; i < 20; i++) {
        if (i >= 15) await vi.advanceTimersByTimeAsync(100)
        const capturedAt = startedAt + (i + 1) * 100
        microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame: i * 1_600, capturedAt, samples: sineChunk(0.05) })
      }
      expect(sessions.getSnapshot().gaps).toEqual([])
      expect(engine.run.write.mock.calls.map(([{ startFrame }]) => startFrame / 1_600)).toEqual(
        Array.from({ length: 20 }, (_, i) => i)
      )
    })

    it('does not take speech for lost that arrived late while the device was already silent', async () => {
      const { captureId } = await startRunning()
      const startedAt = Date.now()
      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'opened', device: 'Mic' } })
      // The device stops after six seconds. The last half second of it is delivered late.
      await vi.advanceTimersByTimeAsync(500)
      for (let i = 0; i < 60; i++) {
        await vi.advanceTimersByTimeAsync(100)
        microphone.write(CAPTION_WINDOW_ID, {
          captureId,
          startFrame: i * 1_600,
          capturedAt: startedAt + (i + 1) * 100,
          samples: sineChunk(0.05)
        })
      }
      await vi.advanceTimersByTimeAsync(2_500)
      microphone.report(CAPTION_WINDOW_ID, {
        captureId,
        event: { type: 'unavailable', quietSince: startedAt + 6_000 }
      })
      await vi.advanceTimersByTimeAsync(600)
      microphone.write(CAPTION_WINDOW_ID, {
        captureId: lastRequest()!.captureId,
        startFrame: 0,
        capturedAt: Date.now(),
        samples: sineChunk(0.05)
      })
      expect(sessions.getSnapshot().gaps).toEqual([{ fromMs: 6_000, toMs: 9_500, reason: 'audio-lost' }])
    })

    it('keeps the place of audio that waited until the page had to drop some', async () => {
      const { captureId } = await startRunning()
      const startedAt = Date.now()
      await vi.advanceTimersByTimeAsync(13_500)
      // The page kept the first ten seconds and dropped what came after them.
      for (const i of [...Array(100).keys(), 134]) {
        microphone.write(CAPTION_WINDOW_ID, {
          captureId,
          startFrame: i * 1_600,
          capturedAt: startedAt + (i + 1) * 100,
          samples: sineChunk(0.05)
        })
      }
      expect(engine.run.write.mock.calls[0][0].startFrame).toBe(0)
      expect(engine.run.write.mock.lastCall![0].startFrame).toBe(134 * 1_600)
      expect(sessions.getSnapshot().gaps).toEqual([{ fromMs: 10_000, toMs: 13_400, reason: 'audio-lost' }])
    })

    it.each([
      ['what the page counted', 3_200, { fromMs: 100, toMs: 200, reason: 'audio-lost' }],
      ['an estimate if the page gives no answer', undefined, { fromMs: 100, toMs: 600, reason: 'audio-lost' }]
    ])('reports what still waited when the session was paused: %s', async (_, frames, gap) => {
      const { sessionId, captureId } = await startRunning()
      await vi.advanceTimersByTimeAsync(100)
      microphone.write(CAPTION_WINDOW_ID, {
        captureId,
        startFrame: 0,
        capturedAt: Date.now(),
        samples: sineChunk(0.05)
      })
      await vi.advanceTimersByTimeAsync(540)
      sessions.pause(sessionId)
      const answer = { captureId, event: { type: 'closed' as const, frames: frames ?? 0 } }
      microphone.report(OTHER_WINDOW_ID, answer)
      microphone.report(CAPTION_WINDOW_ID, { ...answer, captureId: crypto.randomUUID() })
      expect(sessions.getSnapshot().gaps).toEqual([])

      if (frames !== undefined) microphone.report(CAPTION_WINDOW_ID, answer)
      else await vi.advanceTimersByTimeAsync(1_000)
      expect(sessions.getSnapshot().gaps).toEqual([gap])

      // An answer that comes too late changes nothing any more.
      await vi.advanceTimersByTimeAsync(2_000)
      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'closed', frames: 9_600 } })
      expect(sessions.getSnapshot().gaps).toEqual([gap])
    })

    it('reports what still waited when the window is closed', async () => {
      const { captureId } = await startRunning()
      await vi.advanceTimersByTimeAsync(100)
      microphone.write(CAPTION_WINDOW_ID, {
        captureId,
        startFrame: 0,
        capturedAt: Date.now(),
        samples: sineChunk(0.05)
      })
      await vi.advanceTimersByTimeAsync(540)
      captionWindowAlive = false
      destroyedListener?.({ id: CAPTION_WINDOW_ID })
      expect(sessions.getSnapshot().gaps).toEqual([{ fromMs: 100, toMs: 600, reason: 'audio-lost' }])
    })

    it('reports nothing when only a started piece is lost with a pause', async () => {
      const { sessionId, captureId } = await startRunning()
      await vi.advanceTimersByTimeAsync(100)
      microphone.write(CAPTION_WINDOW_ID, {
        captureId,
        startFrame: 0,
        capturedAt: Date.now(),
        samples: sineChunk(0.05)
      })
      await vi.advanceTimersByTimeAsync(90)
      sessions.pause(sessionId)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(sessions.getSnapshot().gaps).toEqual([])
    })

    it('keeps the capture when this process was blocked and the audio still waits', async () => {
      const { captureId } = await startRunning()
      microphone.write(CAPTION_WINDOW_ID, {
        captureId,
        startFrame: 0,
        capturedAt: Date.now(),
        samples: sineChunk(0.05)
      })
      const requestsBefore = requested.length

      // Blocked for five seconds: the timer is overdue before any waiting audio can be read.
      vi.setSystemTime(Date.now() + 5_000)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(requested).toHaveLength(requestsBefore)
      expect(
        microphone.write(CAPTION_WINDOW_ID, {
          captureId,
          startFrame: 1_600,
          capturedAt: Date.now(),
          samples: sineChunk(0.05)
        })
      ).toBe(true)

      await vi.advanceTimersByTimeAsync(3_000)
      expect(
        microphone.write(CAPTION_WINDOW_ID, {
          captureId,
          startFrame: 3_200,
          capturedAt: Date.now(),
          samples: sineChunk(0.05)
        })
      ).toBe(false)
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
      expect(lastRequest()).toBeUndefined()
      expect(grants.at(-1)?.disposed).toBe(true)

      sessions.resume(sessionId)
      const afterResume = lastRequest()!
      expect(afterResume.captureId).not.toBe(captureId)

      runtime.power.emit('lock')
      expect(lastRequest()).toBeUndefined()
      expect(state()).toMatchObject({ phase: 'paused', reason: 'screen-locked' })
      runtime.power.emit('resume')
      expect(state().phase).toBe('paused')
      expect(lastRequest()).toBeUndefined()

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
      expect(requested.slice(requestsWhilePaused).filter(([, requests]) => requests.length > 0)).toEqual([])
      expect(grants).toHaveLength(grantsWhilePaused)
      expect(microphone.getState().capture).toBe('off')

      ready.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(state()).toMatchObject({ phase: 'paused', reason: 'user' })
      sessions.resume(sessionId)
      expect(lastRequest()).toBeDefined()
    })

    it.each(['lock', 'suspend'])('releases the microphone at once on %s while the direction changes', async (event) => {
      const { sessionId, captureId } = await startRunning()
      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'opened', device: 'Mic' } })
      engine.run.setDirections = vi.fn(() => new Promise<void>(() => {}))
      await sessions.setDirections(sessionId, [ZH_EN])
      expect(grants.at(-1)?.disposed).toBe(false)

      runtime.power.emit(event)
      expect(state().phase).toBe('switching')
      expect(lastRequest()).toBeUndefined()
      expect(grants.every((grant) => grant.disposed)).toBe(true)
      expect(microphone.getState().capture).toBe('off')
    })

    it('keeps the gap of a lost device when the session fails before the device returns', async () => {
      const { captureId } = await startRunning()
      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'opened', device: 'Mic' } })
      await vi.advanceTimersByTimeAsync(100)
      microphone.write(CAPTION_WINDOW_ID, {
        captureId,
        startFrame: 0,
        capturedAt: Date.now(),
        samples: sineChunk(0.05)
      })
      microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'unavailable' } })
      await vi.advanceTimersByTimeAsync(400)

      engine.emit({ type: 'failed', reason: 'engine_failed' })
      expect(state()).toMatchObject({ phase: 'failed', reason: 'engine_failed' })
      expect(sessions.getSnapshot().gaps).toEqual([{ fromMs: 100, toMs: 500, reason: 'audio-lost' }])
    })

    it('begins a new capture with a gap when the page of the caption window loads again', async () => {
      const { captureId } = await startRunning()
      await vi.advanceTimersByTimeAsync(100)
      microphone.write(CAPTION_WINDOW_ID, {
        captureId,
        startFrame: 0,
        capturedAt: Date.now(),
        samples: sineChunk(0.05)
      })

      await vi.advanceTimersByTimeAsync(900)
      const [reloaded] = microphone.attach(CAPTION_WINDOW_ID)
      expect(reloaded.captureId).not.toBe(captureId)
      expect(reloaded).toEqual(lastRequest())
      expect(
        microphone.write(CAPTION_WINDOW_ID, {
          captureId,
          startFrame: 1_600,
          capturedAt: Date.now(),
          samples: sineChunk(0.05)
        })
      ).toBe(false)

      await vi.advanceTimersByTimeAsync(200)
      microphone.write(CAPTION_WINDOW_ID, {
        captureId: reloaded.captureId,
        startFrame: 0,
        capturedAt: Date.now(),
        samples: sineChunk(0.05)
      })
      expect(engine.run.write.mock.lastCall![0].startFrame).toBe(1_100 * 16)
      expect(sessions.getSnapshot().gaps).toEqual([{ fromMs: 100, toMs: 1_100, reason: 'audio-lost' }])
    })

    it.each(['done', 'failed'])(
      'reports all of an outage that outlasts a direction change which is %s',
      async (outcome) => {
        const { sessionId, captureId } = await startRunning()
        microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'opened', device: 'Mic' } })

        const ready = Promise.withResolvers<void>()
        engine.run.setDirections = vi.fn(() => ready.promise)
        await sessions.setDirections(sessionId, [{ source: 'zh', target: 'en' }])
        expect(state().phase).toBe('switching')

        microphone.report(CAPTION_WINDOW_ID, { captureId, event: { type: 'unavailable' } })
        await vi.advanceTimersByTimeAsync(3_500)
        expect(state().phase).toBe('switching')

        // Choosing another device now does not open it: the session is about to pause.
        const requestsBefore = requested.length
        MockMainPreferenceServiceUtils.setPreferenceValue('feature.interpretation.microphone.device_id', 'usb-mic')
        await vi.advanceTimersByTimeAsync(1_000)
        expect(requested.slice(requestsBefore).filter(([, requests]) => requests.length > 0)).toEqual([])

        if (outcome === 'done') ready.resolve()
        else engine.emit({ type: 'failed', reason: 'engine_failed' })
        await vi.advanceTimersByTimeAsync(0)
        expect(state()).toMatchObject(
          outcome === 'done'
            ? { phase: 'paused', reason: 'microphone-unavailable' }
            : { phase: 'failed', reason: 'engine_failed' }
        )
        expect(sessions.getSnapshot().clock.elapsedMs).toBe(4_500)
        expect(sessions.getSnapshot().gaps).toEqual([{ fromMs: 0, toMs: 4_500, reason: 'audio-lost' }])
      }
    )
  })

  describe('speech detector', () => {
    /** Stands in for the shared detector: the test decides whether someone speaks. */
    class ManualDetector implements SpeechDetector {
      reading = { speaking: false }
      readonly push = vi.fn<SpeechDetector['push']>()
    }
    const listening = () => sessions.getSnapshot().listening

    it('tells speech, noise, silence and a missing signal apart, and reports nothing without a detector', async () => {
      const { captureId } = await startRunning()
      let startFrame = 0
      const hear = (samples: Float32Array<ArrayBuffer>) => {
        microphone.write(CAPTION_WINDOW_ID, { captureId, startFrame, capturedAt: Date.now(), samples })
        startFrame += CAPTURE_CHUNK_FRAMES
        return listening()
      }
      expect(hear(sineChunk(0.1))).toBeUndefined()

      const detector = new ManualDetector()
      const connection = microphone.connectSpeechDetector(detector)
      detector.reading = { speaking: true }
      expect(hear(sineChunk(0.1))).toBe('speech')
      detector.reading = { speaking: false }
      expect(hear(sineChunk(0.05))).toBe('noise')
      expect(hear(sineChunk(0.001))).toBe('silence')
      expect(hear(new Float32Array(CAPTURE_CHUNK_FRAMES))).toBe('no-signal')

      connection.dispose()
      hear(sineChunk(0.1))
      expect(detector.push).toHaveBeenCalledTimes(4)
      expect(listening()).toBe('no-signal')
    })

    it('hears exactly what the engine gets, silence included', async () => {
      const detector = new ManualDetector()
      microphone.connectSpeechDetector(detector)
      const { captureId } = await startRunning()
      microphone.write(CAPTION_WINDOW_ID, {
        captureId,
        startFrame: 0,
        capturedAt: Date.now(),
        samples: sineChunk(0.05)
      })
      microphone.write(CAPTION_WINDOW_ID, {
        captureId,
        startFrame: 4_800,
        capturedAt: Date.now(),
        samples: new Float32Array(CAPTURE_CHUNK_FRAMES)
      })
      expect(engine.run.write).toHaveBeenCalledTimes(2)
      expect(detector.push.mock.calls).toEqual(engine.run.write.mock.calls)
    })

    it('keeps the audio going when the detector fails', async () => {
      const { sessionId, captureId } = await startRunning()
      const detector = new ManualDetector()
      detector.push.mockImplementation(() => {
        throw new Error('broken')
      })
      microphone.connectSpeechDetector(detector)

      expect(
        microphone.write(CAPTION_WINDOW_ID, {
          captureId,
          startFrame: 0,
          capturedAt: Date.now(),
          samples: sineChunk(0.05)
        })
      ).toBe(true)
      expect(
        microphone.write(CAPTION_WINDOW_ID, {
          captureId,
          startFrame: 1_600,
          capturedAt: Date.now(),
          samples: sineChunk(0.05)
        })
      ).toBe(true)
      expect(engine.run.write).toHaveBeenCalledTimes(2)
      expect(detector.push).toHaveBeenCalledOnce()
      expect(state()).toMatchObject({ phase: 'running', sessionId })
      expect(listening()).toBeUndefined()
    })

    it('stops saying that nobody speaks when the detector fails', async () => {
      const { captureId } = await startRunning()
      const detector = new ManualDetector()
      microphone.connectSpeechDetector(detector)
      microphone.write(CAPTION_WINDOW_ID, {
        captureId,
        startFrame: 0,
        capturedAt: Date.now(),
        samples: sineChunk(0.001)
      })
      expect(listening()).toBe('silence')

      detector.push.mockImplementation(() => {
        throw new Error('broken')
      })
      microphone.write(CAPTION_WINDOW_ID, {
        captureId,
        startFrame: 1_600,
        capturedAt: Date.now(),
        samples: sineChunk(0.1)
      })
      expect(listening()).toBe('speech')
    })
  })
})
