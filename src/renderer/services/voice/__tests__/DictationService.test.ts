import { mockUsePreference } from '@test-mocks/renderer/usePreference'
import { afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

import type * as PreferenceServiceModule from '@renderer/data/PreferenceService'
import { preferenceService } from '@renderer/data/PreferenceService'
import { APPLE_ASR_MODEL_ID, FUNASR_MODEL_ID, TranscriptionLanguageSource } from '@shared/ai/localVoice'

import { DictationService } from '../DictationService'
import type {
  InstallableTranscriptionAsset,
  ResolvedTranscriptionPreferences,
  VoiceCommandEvent
} from '../VoiceService'
import { VoiceTargetManager } from '../VoiceTargetManager'

const WEBM_HEADER = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])

beforeAll(() => {
  if (typeof Blob.prototype.arrayBuffer !== 'function') {
    Blob.prototype.arrayBuffer = function (this: Blob): Promise<ArrayBuffer> {
      return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result as ArrayBuffer)
        reader.onerror = () => reject(reader.error)
        reader.readAsArrayBuffer(this)
      })
    }
  }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, reject, resolve }
}

class FakeMediaRecorder {
  state: RecordingState = 'inactive'
  ondataavailable: ((event: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  readonly start = vi.fn(() => {
    this.state = 'recording'
  })
  readonly stop = vi.fn(() => {
    if (this.state === 'inactive') return
    this.state = 'inactive'
    this.chunks.forEach((chunk) => this.ondataavailable?.({ data: chunk }))
    this.onstop?.()
  })

  constructor(private readonly chunks: Blob[]) {}
}

function operation<T>(sessionId: string, requestId: string, result: Promise<T>) {
  return { sessionId, requestId, result }
}

function createHarness(
  options: {
    chunks?: Blob[]
    getUserMedia?: Mock<(constraints: MediaStreamConstraints) => Promise<MediaStream>>
    readMicrophoneDeviceId?: () => Promise<string | null>
    now?: () => number
    targetManager?: VoiceTargetManager
  } = {}
) {
  let sessionNumber = 0
  let requestNumber = 0
  const events: string[] = []
  const commandListeners = new Set<(event: VoiceCommandEvent) => void>()
  const interruptionListeners = new Set<() => void>()
  const chunks = options.chunks ?? [new Blob([WEBM_HEADER]), new Blob([new Uint8Array([0x42, 0x82])])]
  const tracks = [{ stop: vi.fn() }, { stop: vi.fn() }]
  const stream = { getTracks: () => tracks } as unknown as MediaStream
  const getUserMedia = options.getUserMedia ?? vi.fn(async () => stream)
  const recorders: FakeMediaRecorder[] = []
  const createMediaRecorder = vi.fn<(stream: MediaStream, recorderOptions: MediaRecorderOptions) => FakeMediaRecorder>(
    () => {
      const recorder = new FakeMediaRecorder(chunks)
      recorders.push(recorder)
      return recorder
    }
  )
  const voice = {
    startStreamingTranscription: () => {
      throw new Error('Unexpected streaming path')
    },
    initialize: vi.fn(async () => {
      events.push('initialize')
    }),
    subscribeCommands: vi.fn((listener: (event: VoiceCommandEvent) => void) => {
      events.push('subscribe')
      commandListeners.add(listener)
      return () => commandListeners.delete(listener)
    }),
    subscribeInterruptions: (listener: () => void) => {
      interruptionListeners.add(listener)
      return () => interruptionListeners.delete(listener)
    },
    resolveTranscriptionPreferences: vi.fn<
      (captured?: ResolvedTranscriptionPreferences) => Promise<ResolvedTranscriptionPreferences | null>
    >(async () => ({
      modelId: APPLE_ASR_MODEL_ID,
      language: { source: TranscriptionLanguageSource.Explicit, locale: 'zh-CN' }
    })),
    readTranscriptionPreferenceInput: vi.fn<() => Promise<ResolvedTranscriptionPreferences | null>>(async () => ({
      modelId: APPLE_ASR_MODEL_ID,
      language: { source: TranscriptionLanguageSource.Explicit, locale: 'zh-CN' }
    })),
    startRecording: vi.fn(() => {
      events.push('start-recording')
      sessionNumber += 1
      requestNumber += 1
      return operation(
        `session-${sessionNumber}`,
        `request-${requestNumber}`,
        Promise.resolve({ revision: sessionNumber, phase: 'recording' as const, sessionId: `session-${sessionNumber}` })
      )
    }),
    createRecording: vi.fn<
      (input: { sessionId: string; audio: Uint8Array; durationMs: number }) => Promise<{
        readonly id: 'file-1'
        readonly origin: 'internal'
      }>
    >(async () => ({ id: 'file-1', origin: 'internal' })),
    transcribe: vi.fn((input: { sessionId: string }) => {
      requestNumber += 1
      return operation(
        input.sessionId,
        `request-${requestNumber}`,
        Promise.resolve({ sessionId: input.sessionId, requestId: `request-${requestNumber}`, text: 'hello world' })
      )
    }),
    retryTranscription: vi.fn((input: { sessionId: string }) => {
      requestNumber += 1
      return operation(
        input.sessionId,
        `request-${requestNumber}`,
        Promise.resolve({ sessionId: input.sessionId, requestId: `request-${requestNumber}`, text: 'retry text' })
      )
    }),
    abortTranscription: vi.fn(async () => undefined),
    discardSession: vi.fn<(sessionId: string) => Promise<void>>(async () => undefined),
    findInstallableTranscriptionAsset: vi.fn<
      (input: ResolvedTranscriptionPreferences) => Promise<InstallableTranscriptionAsset | 'ready' | null>
    >(async () => null),
    installTranscriptionAsset: vi.fn(
      (_input: { modelId: string; language: string; source?: string }): ReturnType<typeof operation<void>> =>
        operation('install-1', 'request-install', Promise.resolve())
    )
  }
  const targetManager = options.targetManager ?? new VoiceTargetManager()
  const replaceRange = vi.fn(() => true)
  const owner = { closed: false } as Window
  const unbind = targetManager.bind({
    targetId: 'composer',
    owner,
    sourceEntityId: 'topic-a',
    captureReplaceRange: () => ({ from: 2, to: 5 }),
    replaceRange
  })
  targetManager.markCurrent('composer')
  const clipboard = { writeText: vi.fn(async () => undefined) }
  const service = new DictationService({
    voice,
    targets: targetManager,
    mediaDevices: { getUserMedia },
    createMediaRecorder,
    clipboard,
    readMicrophoneDeviceId: options.readMicrophoneDeviceId ?? (async () => null),
    now: options.now
  })

  return {
    clipboard,
    createMediaRecorder,
    emitCommand: (sessionId: string, command: VoiceCommandEvent['command'] = 'stop') => {
      commandListeners.forEach((listener) => listener({ type: 'command', revision: 1, sessionId, command }))
    },
    emitInterruption: () => interruptionListeners.forEach((listener) => listener()),
    events,
    getUserMedia,
    owner,
    recorders,
    replaceRange,
    service,
    stream,
    targetManager,
    tracks,
    unbind,
    voice
  }
}

async function startAndStop(service: DictationService): Promise<void> {
  await service.start()
  await service.stop()
}

beforeEach(async () => {
  await preferenceService.set('feature.voice.recognition.model_id', '')
  vi.useRealTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('DictationService recording lifecycle', () => {
  it.each([undefined, null, 'off', '', 'error', 'subscribe-error'] as const)(
    'requires subscription then a defined On snapshot for admission: %s',
    async (truth) => {
      const real = await vi.importActual<typeof PreferenceServiceModule>('@renderer/data/PreferenceService')
      const previousApi = window.api
      let registered = false
      const subscription = deferred<void>()
      const get = vi.fn(async () => {
        expect(registered).toBe(true)
        if (truth === 'error') throw new Error('read unavailable')
        return truth
      })
      const subscribe = vi.fn(async () => {
        await subscription.promise
        if (truth === 'subscribe-error') throw new Error('subscribe unavailable')
        registered = true
      })
      window.api = {
        preference: { get, subscribe, set: vi.fn(async () => undefined), onChanged: vi.fn(() => () => undefined) }
      } as unknown as typeof window.api
      const preferences = new real.PreferenceService()
      await preferences.set('feature.voice.recognition.model_id', '')
      const fresh = vi
        .spyOn(preferenceService, 'ensureFreshSubscription')
        .mockImplementation((key) => preferences.ensureFreshSubscription(key))
      const h = createHarness()
      const phases: string[] = []
      h.service.subscribe(() => phases.push(h.service.getSnapshot().phase))
      try {
        const run = h.service.startScoped()
        await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce())
        expect(get).not.toHaveBeenCalled()
        expect(h.getUserMedia).not.toHaveBeenCalled()
        subscription.resolve()
        await run.result
        if (truth === '') {
          expect(h.service.getSnapshot().phase).toBe('recording')
          expect(h.getUserMedia).toHaveBeenCalledOnce()
        } else {
          expect(h.service.getSnapshot().phase).toBe('idle')
          expect(phases).not.toContain('starting')
          expect(phases).not.toContain('failed')
          expect(h.voice.initialize).not.toHaveBeenCalled()
          expect(h.voice.startRecording).not.toHaveBeenCalled()
          expect(h.getUserMedia).not.toHaveBeenCalled()
        }
        if (truth === 'error') {
          get.mockResolvedValue('')
          await h.service.start()
          expect(get).toHaveBeenCalledTimes(2)
          expect(subscribe).toHaveBeenCalledOnce()
          expect(h.service.getSnapshot().phase).toBe('recording')
          expect(h.getUserMedia).toHaveBeenCalledOnce()
        }
      } finally {
        await h.service.teardown()
        fresh.mockRestore()
        preferences.cleanup()
        window.api = previousApi
      }
    }
  )

  it.each(['', undefined])('blocks Off after a push and optimistic rollback to %s', async (oldValue) => {
    const real = await vi.importActual<typeof PreferenceServiceModule>('@renderer/data/PreferenceService')
    const previousApi = window.api
    const key = 'feature.voice.recognition.model_id' as const
    const read = deferred<string>()
    const write = deferred<void>()
    let push!: (key: string, value: unknown) => void
    const get = vi.fn().mockReturnValueOnce(read.promise).mockResolvedValue('off')
    const set = vi.fn().mockResolvedValue(undefined)
    window.api = {
      preference: {
        get,
        set,
        subscribe: vi.fn(async () => undefined),
        onChanged: (listener: typeof push) => {
          push = listener
          return () => undefined
        }
      }
    } as unknown as typeof window.api
    const preferences = new real.PreferenceService()
    const fresh = vi
      .spyOn(preferenceService, 'ensureFreshSubscription')
      .mockImplementation((k) => preferences.ensureFreshSubscription(k))
    const h = createHarness()
    const phases: string[] = []
    h.service.subscribe(() => phases.push(h.service.getSnapshot().phase))
    try {
      if (oldValue !== undefined) await preferences.set(key, oldValue)
      set.mockReturnValueOnce(write.promise)
      const writing = preferences.set(key, APPLE_ASR_MODEL_ID)
      const failedWrite = expect(writing).rejects.toThrow('write failed')
      const alignment = preferences.ensureFreshSubscription(key)
      await vi.waitFor(() => expect(get).toHaveBeenCalledOnce())
      push(key, 'off')
      write.reject(new Error('write failed'))
      await failedWrite
      expect(preferences.getCachedValue(key)).toBe(oldValue)
      const run = h.service.startScoped()
      await vi.waitFor(() => expect(fresh).toHaveBeenCalledOnce())
      read.resolve('off')
      await run.result
      expect(h.service.getSnapshot().phase).toBe('idle')
      expect(await alignment).toEqual({ ok: true, value: 'off' })
      expect(get).toHaveBeenCalledTimes(2)
      expect(preferences.getCachedValue(key)).toBe('off')
      expect(phases).not.toContain('starting')
      expect(phases).not.toContain('failed')
      expect(h.voice.initialize).not.toHaveBeenCalled()
      expect(h.getUserMedia).not.toHaveBeenCalled()
    } finally {
      await h.service.teardown()
      fresh.mockRestore()
      preferences.cleanup()
      window.api = previousApi
    }
  })

  it('silently cancels admission when all three snapshot attempts race with pushes', async () => {
    const real = await vi.importActual<typeof PreferenceServiceModule>('@renderer/data/PreferenceService')
    const previousApi = window.api
    let push!: (key: string, value: unknown) => void
    const get = vi.fn(async (key: string) => {
      push(key, '')
      return 'off'
    })
    window.api = {
      preference: {
        get,
        subscribe: vi.fn(async () => undefined),
        onChanged: (listener: typeof push) => {
          push = listener
          return () => undefined
        }
      }
    } as unknown as typeof window.api
    const preferences = new real.PreferenceService()
    const fresh = vi
      .spyOn(preferenceService, 'ensureFreshSubscription')
      .mockImplementation((key) => preferences.ensureFreshSubscription(key))
    const h = createHarness()
    const phases: string[] = []
    h.service.subscribe(() => phases.push(h.service.getSnapshot().phase))
    try {
      await h.service.start()
      expect(await fresh.mock.results[0].value).toEqual({ ok: false })
      expect(get).toHaveBeenCalledTimes(3)
      expect(h.service.getSnapshot().phase).toBe('idle')
      expect(phases).not.toContain('starting')
      expect(phases).not.toContain('failed')
      expect(h.voice.initialize).not.toHaveBeenCalled()
      expect(h.voice.startRecording).not.toHaveBeenCalled()
      expect(h.getUserMedia).not.toHaveBeenCalled()
    } finally {
      await h.service.teardown()
      fresh.mockRestore()
      preferences.cleanup()
      window.api = previousApi
    }
  })

  it('does not let an old Off snapshot cancel a newer On recording', async () => {
    const oldRead = deferred<{ ok: true; value: string }>()
    const fresh = vi
      .spyOn(preferenceService, 'ensureFreshSubscription')
      .mockReturnValueOnce(oldRead.promise)
      .mockResolvedValue({ ok: true, value: '' })
    const h = createHarness()
    try {
      const a = h.service.startScoped()
      await vi.waitFor(() => expect(fresh).toHaveBeenCalledOnce())
      await preferenceService.set('feature.voice.recognition.model_id', 'off')
      await preferenceService.set('feature.voice.recognition.model_id', '')
      const b = h.service.startScoped()
      await b.result
      expect(h.service.getSnapshot().phase).toBe('recording')
      oldRead.resolve({ ok: true, value: 'off' })
      await a.result
      expect(h.service.getSnapshot().phase).toBe('recording')
      expect(h.voice.discardSession).not.toHaveBeenCalled()
      expect(h.tracks.every((track) => track.stop.mock.calls.length === 0)).toBe(true)
    } finally {
      await h.service.teardown()
      fresh.mockRestore()
    }
  })

  it('cancels recording when the settings hook writes Off through the shared mock', async () => {
    const h = createHarness()
    await h.service.start()
    expect(h.service.getSnapshot().phase).toBe('recording')
    const [, setModel] = mockUsePreference('feature.voice.recognition.model_id')
    await setModel('off')
    await vi.waitFor(() => expect(h.service.getSnapshot().phase).toBe('idle'))
    expect(h.tracks.every((track) => track.stop.mock.calls.length === 1)).toBe(true)
    await h.service.teardown()
  })

  it('keeps Off cancellation subscribed when an older initialization fails during a new preference read', async () => {
    const h = createHarness()
    const initialization = deferred<void>()
    h.voice.initialize.mockReturnValueOnce(initialization.promise)
    const a = h.service.startScoped()
    await vi.waitFor(() => expect(h.voice.initialize).toHaveBeenCalledOnce())
    await preferenceService.set('feature.voice.recognition.model_id', 'off')
    await vi.waitFor(() => expect(h.service.getSnapshot().phase).toBe('idle'))
    await preferenceService.set('feature.voice.recognition.model_id', '')
    const preferences = deferred<ResolvedTranscriptionPreferences>()
    h.voice.readTranscriptionPreferenceInput.mockReturnValueOnce(preferences.promise)
    const b = h.service.startScoped()
    await vi.waitFor(() => expect(h.voice.readTranscriptionPreferenceInput).toHaveBeenCalledTimes(2))
    initialization.reject(new Error('old initialization failed'))
    await a.result
    await preferenceService.setMultiple({ 'feature.voice.recognition.model_id': 'off' })
    await vi.waitFor(() => expect(h.service.getSnapshot().phase).toBe('idle'))
    await preferenceService.set('feature.voice.recognition.model_id', '')
    preferences.resolve({ modelId: APPLE_ASR_MODEL_ID })
    await b.result
    expect(h.voice.startRecording).not.toHaveBeenCalled()
    expect(h.getUserMedia).not.toHaveBeenCalled()
    expect(h.service.getSnapshot().phase).toBe('idle')
    await h.service.teardown()
  })

  it('releases a cancelled session without waiting for permission and stops its late stream without disturbing a new run', async () => {
    const permission = deferred<MediaStream>()
    const lateTrack = { stop: vi.fn() }
    const lateStream = { getTracks: () => [lateTrack] } as unknown as MediaStream
    const nextStream = { getTracks: () => [{ stop: vi.fn() }] } as unknown as MediaStream
    const getUserMedia = vi
      .fn<() => Promise<MediaStream>>()
      .mockReturnValueOnce(permission.promise)
      .mockResolvedValueOnce(nextStream)
    const h = createHarness({ getUserMedia })
    const a = h.service.startScoped()
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce())
    await preferenceService.setMultiple({ 'feature.voice.recognition.model_id': 'off' })
    await vi.waitFor(() => expect(h.service.getSnapshot().phase).toBe('idle'))
    expect(h.voice.discardSession.mock.calls).toEqual([['session-1']])
    await preferenceService.set('feature.voice.recognition.model_id', '')
    const b = h.service.startScoped()
    await b.result
    expect(h.service.getSnapshot().phase).toBe('recording')
    permission.resolve(lateStream)
    await a.result
    expect(lateTrack.stop).toHaveBeenCalledOnce()
    expect(h.voice.discardSession.mock.calls).toEqual([['session-1']])
    expect(h.service.getSnapshot().phase).toBe('recording')
    expect(h.createMediaRecorder).toHaveBeenCalledOnce()
    await h.service.teardown()
  })

  it.each(['global', 'scoped'] as const)('keeps %s stop pending until microphone permission settles', async (scope) => {
    const permission = deferred<MediaStream>()
    const h = createHarness({ getUserMedia: vi.fn(() => permission.promise) })
    const run = h.service.startScoped()
    await vi.waitFor(() => expect(h.getUserMedia).toHaveBeenCalledOnce())
    let stopped = false
    const stop = (scope === 'scoped' ? run.stop() : h.service.stop()).then(() => {
      stopped = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(stopped).toBe(false)
    expect(h.voice.discardSession).not.toHaveBeenCalled()
    expect(h.service.getSnapshot().phase).toBe('starting')
    permission.resolve(h.stream)
    await Promise.all([stop, run.result])
    expect(stopped).toBe(true)
    expect(h.service.getSnapshot().phase).toBe('idle')
    h.tracks.forEach((track) => expect(track.stop).toHaveBeenCalledOnce())
    expect(h.createMediaRecorder).not.toHaveBeenCalled()
    await h.service.teardown()
  })

  it('clears a completed failure on Off so it cannot reappear on On', async () => {
    const h = createHarness()
    h.voice.readTranscriptionPreferenceInput.mockRejectedValueOnce({ reason: 'unsupported' })
    await h.service.start()
    expect(h.service.getSnapshot().phase).toBe('failed')
    await preferenceService.set('feature.voice.recognition.model_id', 'off')
    await vi.waitFor(() => expect(h.service.getSnapshot().phase).toBe('idle'))
    await preferenceService.set('feature.voice.recognition.model_id', '')
    expect(h.service.getSnapshot()).toEqual({ phase: 'idle', elapsedMs: 0, recoveryAvailable: false })
    await h.service.teardown()
  })

  it('ignores a pending Off read after a newer On run starts', async () => {
    const h = createHarness()
    const oldRead = deferred<ResolvedTranscriptionPreferences | null>()
    h.voice.readTranscriptionPreferenceInput.mockReturnValueOnce(oldRead.promise)
    const old = h.service.startScoped()
    await vi.waitFor(() => expect(h.voice.readTranscriptionPreferenceInput).toHaveBeenCalledOnce())
    await preferenceService.set('feature.voice.recognition.model_id', 'off')
    await preferenceService.set('feature.voice.recognition.model_id', APPLE_ASR_MODEL_ID)
    const next = h.service.startScoped()
    await next.result
    oldRead.resolve(null)
    await old.result
    expect(h.service.getSnapshot().phase).toBe('recording')
    expect(h.voice.startRecording).toHaveBeenCalledOnce()
    expect(h.voice.discardSession).not.toHaveBeenCalled()
    await h.service.teardown()
    await preferenceService.set('feature.voice.recognition.model_id', '')
  })

  it('does not discard any session when Off is selected without local work', async () => {
    const h = createHarness()
    await h.service.initialize()
    await preferenceService.set('feature.voice.recognition.model_id', 'off')
    expect(h.service.getSnapshot().phase).toBe('idle')
    expect(h.voice.abortTranscription).not.toHaveBeenCalled()
    expect(h.voice.discardSession).not.toHaveBeenCalled()
    await h.service.teardown()
    await preferenceService.set('feature.voice.recognition.model_id', '')
  })

  it('does not admit or capture audio when recognition is Off', async () => {
    const h = createHarness()
    h.voice.readTranscriptionPreferenceInput.mockResolvedValueOnce(null)
    await h.service.startScoped().result
    expect(h.service.getSnapshot().phase).toBe('idle')
    expect(h.voice.initialize).not.toHaveBeenCalled()
    expect(h.voice.startRecording).not.toHaveBeenCalled()
    expect(h.getUserMedia).not.toHaveBeenCalled()
    expect(h.voice.discardSession).not.toHaveBeenCalled()
    await h.service.teardown()
  })

  it('cancels recording on Off and preserves a new run after Off to On', async () => {
    const h = createHarness()
    await h.service.start()
    const cleanup = deferred<void>()
    h.voice.discardSession.mockReturnValueOnce(cleanup.promise)
    await preferenceService.set('feature.voice.recognition.model_id', 'off')
    expect(h.recorders[0].state).toBe('inactive')
    h.tracks.forEach((track) => expect(track.stop).toHaveBeenCalled())
    await preferenceService.set('feature.voice.recognition.model_id', APPLE_ASR_MODEL_ID)
    const next = h.service.startScoped()
    cleanup.resolve()
    await next.result
    expect(h.service.getSnapshot().phase).toBe('recording')
    expect(h.voice.createRecording).not.toHaveBeenCalled()
    expect(h.voice.transcribe).not.toHaveBeenCalled()
    await preferenceService.set('feature.voice.recognition.model_id', 'off')
    await vi.waitFor(() => expect(h.service.getSnapshot().phase).toBe('idle'))
    expect(h.replaceRange).not.toHaveBeenCalled()
    await preferenceService.set('feature.voice.recognition.model_id', '')
    await h.service.teardown()
  })

  it('does not let a released shortcut stop a newer dictation run', async () => {
    const harness = createHarness()
    const first = harness.service.startScoped()
    await first.result
    const second = harness.service.startScoped()
    await second.result
    await first.stop()
    expect(harness.service.getSnapshot().phase).toBe('recording')
    await second.stop()
    expect(harness.service.getSnapshot().phase).toBe('idle')
    expect(harness.replaceRange).toHaveBeenCalledWith({ from: 2, to: 5 }, 'hello world')
  })
  it('cancels a replacement stopped while the previous recording is still being cleaned up', async () => {
    const cleanup = deferred<void>()
    const harness = createHarness()
    harness.voice.transcribe.mockImplementationOnce(() =>
      operation('session-1', 'request-asr', Promise.reject({ reason: 'no_speech' }))
    )
    harness.voice.discardSession.mockRejectedValueOnce({ reason: 'operation_failed' })
    await startAndStop(harness.service)
    expect(harness.service.getSnapshot()).toEqual({
      phase: 'failed',
      elapsedMs: 0,
      recoveryAvailable: false,
      error: 'operation_failed'
    })

    harness.voice.discardSession.mockReturnValueOnce(cleanup.promise)
    const replacement = harness.service.startScoped()
    await vi.waitFor(() => expect(harness.voice.discardSession).toHaveBeenCalledTimes(2))
    const stopping = replacement.stop()
    cleanup.resolve()
    await Promise.all([replacement.result, stopping])
    try {
      expect(harness.voice.startRecording).toHaveBeenCalledOnce()
      expect(harness.getUserMedia).toHaveBeenCalledOnce()
      expect(harness.service.getSnapshot().phase).toBe('idle')
    } finally {
      await harness.service.cancel()
    }
  })

  it('preserves interrupted audio until the user explicitly transcribes it', async () => {
    const harness = createHarness()
    await harness.service.start()

    harness.emitCommand('session-1', 'interrupt')

    harness.tracks.forEach((track) => expect(track.stop).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(harness.service.getSnapshot().phase).toBe('recorded'))
    expect(harness.voice.createRecording.mock.calls[0][0].audio).toEqual(new Uint8Array([...WEBM_HEADER, 0x42, 0x82]))
    expect(harness.voice.transcribe).not.toHaveBeenCalled()
    expect(harness.voice.discardSession).not.toHaveBeenCalled()
    expect(harness.replaceRange).not.toHaveBeenCalled()

    await harness.service.transcribeRecording()

    expect(harness.replaceRange).toHaveBeenCalledWith({ from: 2, to: 5 }, 'hello world')
    expect(harness.service.getSnapshot().phase).toBe('idle')
  })

  it('does not discard a newer run when the superseded admission or configuration settles', async () => {
    const firstAdmission = deferred<{ revision: number; phase: 'recording'; sessionId: string }>()
    const firstConfiguration = deferred<ResolvedTranscriptionPreferences>()
    const harness = createHarness()
    const firstSelection = {
      modelId: APPLE_ASR_MODEL_ID,
      language: { source: TranscriptionLanguageSource.Explicit, locale: 'zh-CN' as const }
    }
    const secondSelection = {
      modelId: FUNASR_MODEL_ID,
      language: { source: TranscriptionLanguageSource.Explicit, locale: 'en-US' as const }
    }
    harness.voice.readTranscriptionPreferenceInput
      .mockResolvedValueOnce(firstSelection)
      .mockResolvedValueOnce(secondSelection)
    harness.voice.startRecording
      .mockReturnValueOnce(operation('session-1', 'request-1', firstAdmission.promise))
      .mockReturnValueOnce(
        operation(
          'session-2',
          'request-2',
          Promise.resolve({ revision: 2, phase: 'recording', sessionId: 'session-2' })
        )
      )
    harness.voice.resolveTranscriptionPreferences.mockImplementation(async (captured) => captured ?? secondSelection)
    const first = harness.service.start()
    await vi.waitFor(() => expect(harness.voice.startRecording).toHaveBeenCalledTimes(1))

    const second = harness.service.start()
    await vi.waitFor(() => expect(harness.service.getSnapshot().phase).toBe('recording'))
    await second
    expect(harness.voice.discardSession).toHaveBeenCalledWith('session-1')
    expect(harness.voice.resolveTranscriptionPreferences).toHaveBeenCalledWith(secondSelection)
    expect(harness.voice.resolveTranscriptionPreferences).not.toHaveBeenCalledWith(firstSelection)

    firstAdmission.reject({ reason: 'operation_failed' })
    await first
    expect(harness.voice.discardSession).not.toHaveBeenCalledWith('session-2')
    expect(harness.service.getSnapshot().phase).toBe('recording')

    harness.voice.readTranscriptionPreferenceInput.mockResolvedValue({
      modelId: APPLE_ASR_MODEL_ID,
      language: { source: TranscriptionLanguageSource.Explicit, locale: 'ja-JP' }
    })
    await harness.service.stop()
    expect(harness.voice.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-2',
        modelId: FUNASR_MODEL_ID,
        language: secondSelection.language
      })
    )
    expect(harness.voice.discardSession).toHaveBeenCalledWith('session-2')

    const thirdSelection = {
      modelId: APPLE_ASR_MODEL_ID,
      language: { source: TranscriptionLanguageSource.Explicit, locale: 'ja-JP' as const }
    }
    harness.voice.readTranscriptionPreferenceInput
      .mockResolvedValueOnce(thirdSelection)
      .mockResolvedValueOnce(secondSelection)
    harness.voice.startRecording
      .mockReturnValueOnce(
        operation(
          'session-3',
          'request-3',
          Promise.resolve({ revision: 3, phase: 'recording', sessionId: 'session-3' })
        )
      )
      .mockReturnValueOnce(
        operation(
          'session-4',
          'request-4',
          Promise.resolve({ revision: 4, phase: 'recording', sessionId: 'session-4' })
        )
      )
    harness.voice.resolveTranscriptionPreferences.mockReturnValueOnce(firstConfiguration.promise)
    const third = harness.service.start()
    await vi.waitFor(() => expect(harness.voice.resolveTranscriptionPreferences).toHaveBeenCalledWith(thirdSelection))
    const fourth = harness.service.start()
    await vi.waitFor(() => expect(harness.service.getSnapshot().phase).toBe('recording'))
    firstConfiguration.reject({ reason: 'unsupported' })
    await third
    expect(harness.voice.discardSession.mock.calls.filter(([sessionId]) => sessionId === 'session-4')).toHaveLength(0)
    expect(harness.service.getSnapshot().phase).toBe('recording')
    await fourth
    await harness.service.cancel()
  })

  it('discards a retained interrupted recording without transcribing', async () => {
    const harness = createHarness()
    await harness.service.start()
    harness.emitCommand('session-1', 'interrupt')
    await vi.waitFor(() => expect(harness.service.getSnapshot().phase).toBe('recorded'))

    await harness.service.discard()

    expect(harness.voice.discardSession).toHaveBeenCalledWith('session-1')
    expect(harness.voice.transcribe).not.toHaveBeenCalled()
    expect(harness.service.getSnapshot().phase).toBe('idle')
  })

  it('does not automatically transcribe when interruption wins a pending recording save', async () => {
    const saved = deferred<{ readonly id: 'file-1'; readonly origin: 'internal' }>()
    const harness = createHarness()
    harness.voice.createRecording.mockReturnValueOnce(saved.promise)
    await harness.service.start()
    const stopping = harness.service.stop()
    await vi.waitFor(() => expect(harness.voice.createRecording).toHaveBeenCalledOnce())

    harness.emitCommand('session-1', 'interrupt')
    saved.resolve({ id: 'file-1', origin: 'internal' })
    await stopping

    expect(harness.service.getSnapshot().phase).toBe('recorded')
    expect(harness.voice.transcribe).not.toHaveBeenCalled()
    expect(harness.voice.discardSession).not.toHaveBeenCalled()
    await harness.service.discard()
  })

  it('releases a permission stream arriving after interruption without starting capture', async () => {
    const permission = deferred<MediaStream>()
    const harness = createHarness({ getUserMedia: vi.fn(() => permission.promise) })
    const starting = harness.service.start()
    await vi.waitFor(() => expect(harness.getUserMedia).toHaveBeenCalled())

    harness.emitCommand('session-1', 'interrupt')
    permission.resolve(harness.stream)
    await starting

    harness.tracks.forEach((track) => expect(track.stop).toHaveBeenCalledOnce())
    expect(harness.createMediaRecorder).not.toHaveBeenCalled()
    expect(harness.voice.createRecording).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(harness.service.getSnapshot().phase).toBe('idle'))
  })

  it.each(['initialize', 'readTranscriptionPreferenceInput'] as const)(
    'does not admit recording after power interruption during %s',
    async (boundary) => {
      const waiting = deferred<any>()
      const harness = createHarness()
      harness.voice[boundary].mockReturnValueOnce(waiting.promise)
      const starting = harness.service.start()
      await vi.waitFor(() => expect(harness.voice[boundary]).toHaveBeenCalled())

      harness.emitInterruption()
      waiting.resolve({
        modelId: APPLE_ASR_MODEL_ID,
        language: { source: TranscriptionLanguageSource.Explicit, locale: 'zh-CN' }
      })
      await starting

      expect(harness.voice.startRecording).not.toHaveBeenCalled()
      expect(harness.getUserMedia).not.toHaveBeenCalled()
      expect(harness.service.getSnapshot().phase).toBe('idle')
    }
  )

  it('cancels an admission waiting for Main when power interrupts before a recording lease exists', async () => {
    const admission = deferred<{ revision: number; phase: 'recording'; sessionId: string }>()
    const harness = createHarness()
    harness.voice.startRecording.mockReturnValueOnce(operation('session-1', 'request-1', admission.promise))
    const starting = harness.service.start()
    await vi.waitFor(() => expect(harness.voice.startRecording).toHaveBeenCalled())

    harness.emitInterruption()
    admission.resolve({ revision: 1, phase: 'recording', sessionId: 'session-1' })
    await starting

    expect(harness.getUserMedia).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(harness.service.getSnapshot().phase).toBe('idle'))
  })

  it.each([false, true])(
    'does not replace a failed session after power interrupts its pending cleanup (cleanup fails: %s)',
    async (fails) => {
      const cleanup = deferred<void>()
      const harness = createHarness()
      harness.createMediaRecorder.mockImplementationOnce(() => {
        throw new Error('recorder setup failed')
      })
      harness.voice.discardSession.mockRejectedValueOnce({ reason: 'operation_failed' })
      await harness.service.start()
      expect(harness.service.getSnapshot()).toMatchObject({ phase: 'failed', error: 'operation_failed' })
      harness.voice.discardSession.mockReturnValueOnce(cleanup.promise)
      const replacing = harness.service.start()
      await vi.waitFor(() => expect(harness.voice.discardSession).toHaveBeenCalledTimes(2))

      harness.emitInterruption()
      if (fails) cleanup.reject({ reason: 'operation_failed' })
      else cleanup.resolve()
      await replacing

      expect(harness.voice.startRecording).toHaveBeenCalledTimes(1)
      expect(harness.getUserMedia).toHaveBeenCalledTimes(1)
      await vi.waitFor(() =>
        expect(harness.service.getSnapshot()).toMatchObject(
          fails ? { phase: 'failed', error: 'operation_failed' } : { phase: 'idle' }
        )
      )
      await harness.service.discard()
    }
  )

  it('uses the recognition preferences captured at recording start and the bound source entity', async () => {
    const harness = createHarness()

    await harness.service.start()
    harness.voice.resolveTranscriptionPreferences.mockResolvedValue({ modelId: FUNASR_MODEL_ID })
    await harness.service.stop()

    expect(harness.voice.startRecording).toHaveBeenCalledWith({ source: 'dictation', sourceEntityId: 'topic-a' })
    expect(harness.voice.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'local-voice::apple-system-asr',
        language: { source: TranscriptionLanguageSource.Explicit, locale: 'zh-CN' }
      })
    )
    expect(harness.replaceRange).toHaveBeenCalledWith({ from: 2, to: 5 }, 'hello world')
  })

  it('waits for Main admission before requesting the microphone and uses the exact WebM recorder type', async () => {
    const admission = deferred<{ revision: number; phase: 'recording'; sessionId: string }>()
    const harness = createHarness()
    harness.voice.startRecording.mockReturnValueOnce(operation('session-a', 'request-a', admission.promise))

    const starting = harness.service.start()
    await Promise.resolve()
    expect(harness.getUserMedia).not.toHaveBeenCalled()

    admission.resolve({ revision: 1, phase: 'recording', sessionId: 'session-a' })
    await starting

    expect(harness.getUserMedia).toHaveBeenCalledWith({ audio: true, video: false })
    expect(harness.createMediaRecorder).toHaveBeenCalledWith(harness.stream, {
      mimeType: 'audio/webm;codecs=opus'
    })
    expect(harness.service.getSnapshot()).toEqual({
      phase: 'recording',
      elapsedMs: 0,
      recoveryAvailable: false
    })
  })

  it('registers the complete real Blob bytes and duration before transcribing and inserting the captured range', async () => {
    let now = 1_000
    const harness = createHarness({ now: () => now })
    await harness.service.start()
    const otherReplaceRange = vi.fn(() => true)
    harness.targetManager.bind({
      targetId: 'other-composer',
      owner: { closed: false } as Window,
      sourceEntityId: 'topic-b',
      captureReplaceRange: () => ({ from: 0, to: 0 }),
      replaceRange: otherReplaceRange
    })
    harness.targetManager.markCurrent('other-composer')
    now = 2_234

    await harness.service.stop()

    const recording = harness.voice.createRecording.mock.calls[0][0]
    expect(recording).toMatchObject({ sessionId: 'session-1', durationMs: 1_234 })
    expect(recording.audio).toEqual(new Uint8Array([...WEBM_HEADER, 0x42, 0x82]))
    expect(Array.from(recording.audio.slice(0, 4))).toEqual(Array.from(WEBM_HEADER))
    expect(harness.voice.transcribe).toHaveBeenCalledWith({
      sessionId: 'session-1',
      fileEntryId: 'file-1',
      modelId: APPLE_ASR_MODEL_ID,
      language: { source: TranscriptionLanguageSource.Explicit, locale: 'zh-CN' }
    })
    expect(harness.replaceRange).toHaveBeenCalledWith({ from: 2, to: 5 }, 'hello world')
    expect(otherReplaceRange).not.toHaveBeenCalled()
    harness.tracks.forEach((track) => expect(track.stop).toHaveBeenCalledOnce())
    expect(harness.voice.discardSession).toHaveBeenCalledWith('session-1')
    expect(harness.service.getSnapshot()).toEqual({ phase: 'idle', elapsedMs: 0, recoveryAvailable: false })
  })

  it('updates elapsed time and automatically stops and transcribes at 300000ms', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const harness = createHarness()
    await harness.service.start()

    await vi.advanceTimersByTimeAsync(2_000)
    expect(harness.service.getSnapshot()).toMatchObject({ phase: 'recording', elapsedMs: 2_000 })

    await vi.advanceTimersByTimeAsync(298_000)
    await vi.waitFor(() => expect(harness.voice.transcribe).toHaveBeenCalledOnce())

    expect(harness.voice.createRecording.mock.calls[0][0].durationMs).toBe(300_000)
    harness.tracks.forEach((track) => expect(track.stop).toHaveBeenCalledOnce())
  })

  it('stops every track and discards without transcribing when cancelled', async () => {
    const harness = createHarness()
    await harness.service.start()

    await harness.service.cancel()

    expect(harness.recorders[0].stop).toHaveBeenCalledOnce()
    harness.tracks.forEach((track) => expect(track.stop).toHaveBeenCalledOnce())
    expect(harness.voice.discardSession).toHaveBeenCalledWith('session-1')
    expect(harness.voice.createRecording).not.toHaveBeenCalled()
    expect(harness.voice.transcribe).not.toHaveBeenCalled()
    expect(harness.replaceRange).not.toHaveBeenCalled()
    expect(harness.service.getSnapshot()).toEqual({ phase: 'idle', elapsedMs: 0, recoveryAvailable: false })
  })

  it('lets the scoped owner stop its recording and discard the admitted lease', async () => {
    const harness = createHarness()

    const run = harness.service.startScoped()
    await run.result
    await run.cancel()

    expect(harness.recorders[0].stop).toHaveBeenCalledOnce()
    harness.tracks.forEach((track) => expect(track.stop).toHaveBeenCalledOnce())
    expect(harness.voice.discardSession).toHaveBeenCalledWith('session-1')
    expect(harness.voice.createRecording).not.toHaveBeenCalled()
    expect(harness.service.getSnapshot()).toEqual({ phase: 'idle', elapsedMs: 0, recoveryAvailable: false })
  })

  it('cancels a scoped run while initialize is pending without admitting a recording later', async () => {
    const initialization = deferred<void>()
    const harness = createHarness()
    harness.voice.initialize.mockReturnValueOnce(initialization.promise)

    const run = harness.service.startScoped()
    await vi.waitFor(() => expect(harness.voice.initialize).toHaveBeenCalledOnce())
    await run.cancel()
    initialization.resolve()
    await run.result

    expect(harness.voice.startRecording).not.toHaveBeenCalled()
    expect(harness.getUserMedia).not.toHaveBeenCalled()
    expect(harness.service.getSnapshot()).toEqual({ phase: 'idle', elapsedMs: 0, recoveryAvailable: false })
  })

  it('cancels a pending scoped admission without requesting the microphone after it resolves', async () => {
    const admission = deferred<{ revision: number; phase: 'recording'; sessionId: string }>()
    const harness = createHarness()
    harness.voice.startRecording.mockReturnValueOnce(operation('session-a', 'request-a', admission.promise))

    const run = harness.service.startScoped()
    await vi.waitFor(() => expect(harness.voice.startRecording).toHaveBeenCalledOnce())
    await run.cancel()
    admission.resolve({ revision: 1, phase: 'recording', sessionId: 'session-a' })
    await run.result

    expect(harness.getUserMedia).not.toHaveBeenCalled()
    expect(harness.voice.discardSession).toHaveBeenCalledWith('session-a')
    expect(harness.service.getSnapshot()).toEqual({ phase: 'idle', elapsedMs: 0, recoveryAvailable: false })
  })

  it('stops a late permission stream after its scoped owner cancels', async () => {
    const permission = deferred<MediaStream>()
    const lateTracks = [{ stop: vi.fn() }, { stop: vi.fn() }]
    const lateStream = { getTracks: () => lateTracks } as unknown as MediaStream
    const getUserMedia = vi.fn<(constraints: MediaStreamConstraints) => Promise<MediaStream>>(() => permission.promise)
    const harness = createHarness({ getUserMedia })

    const run = harness.service.startScoped()
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledWith({ audio: true, video: false }))
    const cancelled = run.cancel()
    expect(harness.voice.discardSession).not.toHaveBeenCalled()
    permission.resolve(lateStream)
    await cancelled
    await run.result

    lateTracks.forEach((track) => expect(track.stop).toHaveBeenCalledOnce())
    expect(harness.createMediaRecorder).not.toHaveBeenCalled()
    expect(harness.voice.discardSession).toHaveBeenCalledWith('session-1')
    expect(harness.service.getSnapshot()).toEqual({ phase: 'idle', elapsedMs: 0, recoveryAvailable: false })
  })

  it('does not let an older scoped owner cancel a replacement recording', async () => {
    const firstTrack = { stop: vi.fn() }
    const secondTrack = { stop: vi.fn() }
    const firstStream = { getTracks: () => [firstTrack] } as unknown as MediaStream
    const secondStream = { getTracks: () => [secondTrack] } as unknown as MediaStream
    const getUserMedia = vi
      .fn<(constraints: MediaStreamConstraints) => Promise<MediaStream>>()
      .mockResolvedValueOnce(firstStream)
      .mockResolvedValueOnce(secondStream)
    const harness = createHarness({ getUserMedia })

    const first = harness.service.startScoped()
    await first.result
    const second = harness.service.startScoped()
    await second.result
    await first.cancel()

    expect(firstTrack.stop).toHaveBeenCalledOnce()
    expect(secondTrack.stop).not.toHaveBeenCalled()
    expect(harness.voice.discardSession).not.toHaveBeenCalledWith('session-2')
    expect(harness.service.getSnapshot().phase).toBe('recording')

    await second.cancel()
    expect(secondTrack.stop).toHaveBeenCalledOnce()
    expect(harness.voice.discardSession).toHaveBeenCalledWith('session-2')
  })

  it('keeps replacement recording timers when an older permission request rejects late', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const firstPermission = deferred<MediaStream>()
    const replacementTrack = { stop: vi.fn() }
    const replacementStream = { getTracks: () => [replacementTrack] } as unknown as MediaStream
    const getUserMedia = vi
      .fn<(constraints: MediaStreamConstraints) => Promise<MediaStream>>()
      .mockReturnValueOnce(firstPermission.promise)
      .mockResolvedValueOnce(replacementStream)
    const harness = createHarness({ getUserMedia })

    const first = harness.service.startScoped()
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1))
    const replacement = harness.service.startScoped()
    firstPermission.reject(new DOMException('late denial', 'NotAllowedError'))
    await replacement.result
    expect(harness.service.getSnapshot().phase).toBe('recording')
    await first.result
    await vi.advanceTimersByTimeAsync(300_000)

    await vi.waitFor(() => expect(harness.voice.transcribe).toHaveBeenCalledOnce())
    expect(replacementTrack.stop).toHaveBeenCalledOnce()
  })

  it('cleans the previous session and tracks before a new recording, and cleans the replacement on teardown', async () => {
    const firstTrack = { stop: vi.fn() }
    const secondTrack = { stop: vi.fn() }
    const firstStream = { getTracks: () => [firstTrack] } as unknown as MediaStream
    const secondStream = { getTracks: () => [secondTrack] } as unknown as MediaStream
    const getUserMedia = vi
      .fn<(constraints: MediaStreamConstraints) => Promise<MediaStream>>()
      .mockResolvedValueOnce(firstStream)
      .mockResolvedValueOnce(secondStream)
    const harness = createHarness({ getUserMedia })
    await harness.service.start()

    await harness.service.start()

    expect(firstTrack.stop).toHaveBeenCalledOnce()
    expect(harness.voice.discardSession.mock.calls[0][0]).toBe('session-1')
    expect(harness.service.getSnapshot().phase).toBe('recording')

    await harness.service.teardown()
    expect(secondTrack.stop).toHaveBeenCalledOnce()
    expect(harness.voice.discardSession.mock.calls.at(-1)?.[0]).toBe('session-2')
  })

  it('subscribes before admission and stops a late permission stream after a matching Main stop', async () => {
    const permission = deferred<MediaStream>()
    const lateTracks = [{ stop: vi.fn() }, { stop: vi.fn() }]
    const lateStream = { getTracks: () => lateTracks } as unknown as MediaStream
    const getUserMedia = vi.fn<(constraints: MediaStreamConstraints) => Promise<MediaStream>>(() => permission.promise)
    const harness = createHarness({ getUserMedia })

    await harness.service.initialize()
    await harness.service.initialize()
    expect(harness.voice.initialize).toHaveBeenCalledOnce()
    expect(harness.voice.subscribeCommands).toHaveBeenCalledOnce()
    const starting = harness.service.start()
    await vi.waitFor(() => expect(harness.getUserMedia).toHaveBeenCalledWith({ audio: true, video: false }))
    expect(harness.events.slice(0, 3)).toEqual(['subscribe', 'initialize', 'start-recording'])

    harness.emitCommand('another-session')
    expect(harness.voice.discardSession).not.toHaveBeenCalled()
    harness.emitCommand('session-1')
    expect(harness.voice.discardSession).not.toHaveBeenCalled()
    permission.resolve(lateStream)
    await starting

    lateTracks.forEach((track) => expect(track.stop).toHaveBeenCalledOnce())
    expect(harness.createMediaRecorder).not.toHaveBeenCalled()
    expect(harness.service.getSnapshot().phase).toBe('idle')
  })

  it('discards an admitted recording when power interrupts preference resolution', async () => {
    const waiting = deferred<ResolvedTranscriptionPreferences>()
    const harness = createHarness()
    harness.voice.resolveTranscriptionPreferences.mockReturnValueOnce(waiting.promise)
    const starting = harness.service.start()
    await vi.waitFor(() => expect(harness.voice.startRecording).toHaveBeenCalled())

    harness.emitInterruption()
    waiting.resolve({
      modelId: APPLE_ASR_MODEL_ID,
      language: { source: TranscriptionLanguageSource.Explicit, locale: 'zh-CN' }
    })
    await starting

    expect(harness.voice.discardSession).toHaveBeenCalledWith('session-1')
    expect(harness.getUserMedia).not.toHaveBeenCalled()
    expect(harness.service.getSnapshot().phase).toBe('idle')
  })

  it('immediately stops the recorder, every track, and buffered chunks on a matching Main stop', async () => {
    const harness = createHarness()
    await harness.service.start()
    const active = (harness.service as unknown as { active?: { chunks: Blob[] } }).active

    harness.emitCommand('another-session')
    expect(harness.recorders[0].stop).not.toHaveBeenCalled()
    harness.emitCommand('session-1')

    expect(harness.recorders[0].stop).toHaveBeenCalledOnce()
    harness.tracks.forEach((track) => expect(track.stop).toHaveBeenCalledOnce())
    expect(active?.chunks).toEqual([])
    await vi.waitFor(() => expect(harness.voice.discardSession).toHaveBeenCalledWith('session-1'))
    await vi.waitFor(() => expect(harness.service.getSnapshot().phase).toBe('idle'))
  })
})

describe('DictationService failure and retry', () => {
  it.each([true, false])(
    'releases a no-speech recording without insertion, recovery or retry (target available: %s)',
    async (targetAvailable) => {
      const harness = createHarness()
      if (!targetAvailable) harness.unbind()
      harness.voice.transcribe.mockImplementationOnce(() =>
        operation('session-1', 'request-asr', Promise.reject({ reason: 'no_speech' }))
      )

      await startAndStop(harness.service)

      expect(harness.service.getSnapshot()).toEqual({
        phase: 'failed',
        elapsedMs: 0,
        recoveryAvailable: false,
        error: 'no_speech'
      })
      expect(harness.replaceRange).not.toHaveBeenCalled()
      expect(harness.service.insertRecovery()).toBe('unavailable')
      await expect(harness.service.copyRecovery()).resolves.toBe(false)
      expect(harness.voice.discardSession).toHaveBeenCalledWith('session-1')
      await harness.service.retry()
      expect(harness.voice.retryTranscription).not.toHaveBeenCalled()

      await harness.service.start()
      expect(harness.service.getSnapshot().phase).toBe('recording')
      await harness.service.cancel()
    }
  )

  it('preserves a no-speech cleanup failure and lets the user discard again', async () => {
    const harness = createHarness()
    harness.voice.transcribe.mockImplementationOnce(() =>
      operation('session-1', 'request-asr', Promise.reject({ reason: 'no_speech' }))
    )
    harness.voice.discardSession.mockRejectedValueOnce({ reason: 'operation_failed' })

    await startAndStop(harness.service)

    expect(harness.service.getSnapshot()).toEqual({
      phase: 'failed',
      elapsedMs: 0,
      recoveryAvailable: false,
      error: 'operation_failed'
    })
    await harness.service.discard()
    expect(harness.service.getSnapshot().phase).toBe('idle')
    expect(harness.voice.discardSession).toHaveBeenCalledTimes(2)
  })

  it('does not touch the target when microphone permission is denied', async () => {
    const getUserMedia = vi.fn().mockRejectedValue(new DOMException('private permission detail', 'NotAllowedError'))
    const harness = createHarness({ getUserMedia })

    await harness.service.start()

    expect(harness.voice.discardSession).toHaveBeenCalledWith('session-1')
    expect(harness.replaceRange).not.toHaveBeenCalled()
    expect(harness.service.getSnapshot()).toEqual({
      phase: 'failed',
      elapsedMs: 0,
      recoveryAvailable: false,
      error: 'microphone_permission'
    })
    expect(JSON.stringify(harness.service.getSnapshot())).not.toContain('private permission detail')
    expect(harness.service.getSnapshot()).not.toHaveProperty('retryAvailable')
  })

  it('retains the same FileEntry after ASR failure and retries with the latest recognition preferences', async () => {
    const transcription = deferred<{ sessionId: string; requestId: string; text: string }>()
    const retry = deferred<{ sessionId: string; requestId: string; text: string }>()
    const audioCanary = new Blob([WEBM_HEADER, 'PRIVATE_AUDIO_CANARY'])
    const harness = createHarness({ chunks: [audioCanary] })
    harness.voice.transcribe.mockReturnValueOnce(operation('session-1', 'request-asr-1', transcription.promise))
    harness.voice.retryTranscription.mockReturnValueOnce(operation('session-1', 'request-asr-2', retry.promise))

    await harness.service.start()
    const stopping = harness.service.stop()
    await vi.waitFor(() => expect(harness.voice.transcribe).toHaveBeenCalledOnce())
    expect((harness.service as unknown as { active?: { chunks: Blob[] } }).active?.chunks).toEqual([])
    transcription.reject({ reason: 'operation_failed' })
    await stopping

    expect(harness.service.getSnapshot()).toMatchObject({
      phase: 'failed',
      recoveryAvailable: false,
      retryAvailable: true,
      error: 'operation_failed'
    })
    expect(harness.voice.discardSession).not.toHaveBeenCalled()
    expect(harness.replaceRange).not.toHaveBeenCalled()

    harness.voice.resolveTranscriptionPreferences.mockResolvedValue({ modelId: FUNASR_MODEL_ID })
    const retrying = harness.service.retry()
    await vi.waitFor(() => expect(harness.voice.retryTranscription).toHaveBeenCalledOnce())
    expect((harness.service as unknown as { active?: { chunks: Blob[] } }).active?.chunks).toEqual([])
    retry.resolve({ sessionId: 'session-1', requestId: 'request-asr-2', text: 'recovered text' })
    await retrying

    expect(harness.voice.retryTranscription).toHaveBeenCalledWith({
      sessionId: 'session-1',
      fileEntryId: 'file-1',
      modelId: FUNASR_MODEL_ID
    })
    expect(harness.replaceRange).toHaveBeenCalledWith({ from: 2, to: 5 }, 'recovered text')
    expect(harness.voice.discardSession).toHaveBeenCalledWith('session-1')
    expect(harness.service.getSnapshot()).toEqual({ phase: 'idle', elapsedMs: 0, recoveryAvailable: false })
  })

  it('prevents duplicate retries while loading the latest language', async () => {
    const preferences = deferred<ResolvedTranscriptionPreferences>()
    const harness = createHarness()
    harness.voice.transcribe.mockImplementationOnce(() =>
      operation('session-1', 'request-asr', Promise.reject({ reason: 'operation_failed' }))
    )
    await startAndStop(harness.service)
    harness.voice.resolveTranscriptionPreferences.mockReturnValueOnce(preferences.promise)

    const retrying = harness.service.retry()
    await harness.service.retry()
    expect(harness.service.getSnapshot().phase).toBe('transcribing')
    expect(harness.voice.retryTranscription).not.toHaveBeenCalled()
    preferences.resolve({
      modelId: APPLE_ASR_MODEL_ID,
      language: { source: TranscriptionLanguageSource.Explicit, locale: 'en-US' }
    })
    await retrying

    expect(harness.voice.retryTranscription).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'session-1',
      fileEntryId: 'file-1',
      modelId: APPLE_ASR_MODEL_ID,
      language: { source: TranscriptionLanguageSource.Explicit, locale: 'en-US' }
    })
    expect(harness.replaceRange).toHaveBeenCalledExactlyOnceWith({ from: 2, to: 5 }, 'retry text')
    expect(harness.service.getSnapshot().phase).toBe('idle')
  })

  it.each(['cancel', 'replace'] as const)('does not revive a pending retry after %s', async (action) => {
    const preferences = deferred<ResolvedTranscriptionPreferences>()
    const harness = createHarness()
    harness.voice.transcribe.mockImplementationOnce(() =>
      operation('session-1', 'request-asr', Promise.reject({ reason: 'operation_failed' }))
    )
    await startAndStop(harness.service)
    harness.voice.resolveTranscriptionPreferences.mockReturnValueOnce(preferences.promise)

    const retrying = harness.service.retry()
    await harness.service.cancel()
    if (action === 'replace') {
      harness.voice.resolveTranscriptionPreferences.mockReset().mockResolvedValue({ modelId: APPLE_ASR_MODEL_ID })
      await harness.service.start()
    }
    preferences.resolve({
      modelId: APPLE_ASR_MODEL_ID,
      language: { source: TranscriptionLanguageSource.Explicit, locale: 'en-US' }
    })
    await retrying

    expect(harness.voice.retryTranscription).not.toHaveBeenCalled()
    expect(harness.replaceRange).not.toHaveBeenCalled()
    expect(harness.voice.discardSession).toHaveBeenCalledWith('session-1')
    expect(harness.service.getSnapshot()).toEqual({
      phase: action === 'replace' ? 'recording' : 'idle',
      elapsedMs: 0,
      recoveryAvailable: false
    })
    await harness.service.cancel()
  })

  it('keeps the recording retryable if resolving updated preferences fails', async () => {
    const harness = createHarness()
    harness.voice.transcribe.mockImplementationOnce(() =>
      operation('session-1', 'request-asr', Promise.reject({ reason: 'operation_failed' }))
    )
    await startAndStop(harness.service)
    harness.voice.resolveTranscriptionPreferences.mockRejectedValueOnce({ reason: 'unsupported' })

    await harness.service.retry()

    expect(harness.service.getSnapshot()).toMatchObject({
      phase: 'failed',
      error: 'unsupported',
      retryAvailable: true,
      recoveryAvailable: false
    })
    expect(harness.voice.retryTranscription).not.toHaveBeenCalled()
    expect(harness.voice.discardSession).not.toHaveBeenCalled()

    await harness.service.retry()
    expect(harness.replaceRange).toHaveBeenCalledExactlyOnceWith({ from: 2, to: 5 }, 'retry text')
    expect(harness.service.getSnapshot().phase).toBe('idle')
  })

  it('aborts transcription and prevents late injection when its scoped owner cancels', async () => {
    const transcription = deferred<{ sessionId: string; requestId: string; text: string }>()
    const harness = createHarness()
    harness.voice.transcribe.mockReturnValueOnce(operation('session-1', 'request-asr', transcription.promise))

    const run = harness.service.startScoped()
    await run.result
    const stopping = harness.service.stop()
    await vi.waitFor(() => expect(harness.voice.transcribe).toHaveBeenCalledOnce())
    await run.cancel()
    transcription.resolve({ sessionId: 'session-1', requestId: 'request-asr', text: 'late private transcript' })
    await stopping

    expect(harness.voice.abortTranscription).toHaveBeenCalledWith({
      sessionId: 'session-1',
      requestId: 'request-asr',
      result: transcription.promise
    })
    expect(harness.voice.discardSession).toHaveBeenCalledWith('session-1')
    expect(harness.replaceRange).not.toHaveBeenCalled()
    expect(harness.service.getSnapshot()).toEqual({ phase: 'idle', elapsedMs: 0, recoveryAvailable: false })
  })

  it('preserves cleanup failure over microphone permission failure', async () => {
    const getUserMedia = vi.fn().mockRejectedValue(new DOMException('denied', 'NotAllowedError'))
    const harness = createHarness({ getUserMedia })
    harness.voice.discardSession.mockRejectedValueOnce({ reason: 'operation_failed' })

    await harness.service.start()

    expect(harness.service.getSnapshot()).toEqual({
      phase: 'failed',
      elapsedMs: 0,
      recoveryAvailable: false,
      error: 'operation_failed'
    })
  })

  it('preserves cleanup failure over recorder setup failure', async () => {
    const harness = createHarness()
    harness.createMediaRecorder.mockImplementationOnce(() => {
      throw new Error('recorder setup failed')
    })
    harness.voice.discardSession.mockRejectedValueOnce({ reason: 'operation_failed' })

    await harness.service.start()

    harness.tracks.forEach((track) => expect(track.stop).toHaveBeenCalledOnce())
    expect(harness.service.getSnapshot()).toEqual({
      phase: 'failed',
      elapsedMs: 0,
      recoveryAvailable: false,
      error: 'operation_failed'
    })
  })
})

describe('DictationService private recovery', () => {
  it.each(['unbound', 'read-only'])('keeps a %s target completion private and recoverable', async (targetState) => {
    const transcription = deferred<{ sessionId: string; requestId: string; text: string }>()
    const harness = createHarness()
    harness.voice.transcribe.mockReturnValueOnce(operation('session-1', 'request-asr', transcription.promise))
    await harness.service.start()
    const stopping = harness.service.stop()
    await vi.waitFor(() => expect(harness.voice.transcribe).toHaveBeenCalledOnce())
    if (targetState === 'unbound') harness.unbind()
    else harness.replaceRange.mockReturnValue(false)
    transcription.resolve({ sessionId: 'session-1', requestId: 'request-asr', text: 'private transcript' })
    await stopping

    const snapshot = harness.service.getSnapshot()
    expect(snapshot).toEqual({ phase: 'recovery', elapsedMs: 0, recoveryAvailable: true })
    expect(JSON.stringify(snapshot)).not.toMatch(/private transcript|audio|path|blob/i)
    expect(harness.voice.discardSession).toHaveBeenCalledWith('session-1')

    const recoveryInsert = vi.fn(() => true)
    harness.targetManager.bind({
      targetId: 'recovery-composer',
      owner: { closed: false } as Window,
      sourceEntityId: 'topic-b',
      captureReplaceRange: () => ({ from: 9, to: 9 }),
      replaceRange: recoveryInsert
    })
    harness.targetManager.markCurrent('recovery-composer')

    expect(harness.service.insertRecovery()).toBe('inserted')
    expect(recoveryInsert).toHaveBeenCalledWith({ from: 9, to: 9 }, 'private transcript')
    expect(harness.service.getSnapshot()).toEqual({ phase: 'idle', elapsedMs: 0, recoveryAvailable: false })
    expect(harness.service.insertRecovery()).toBe('unavailable')
  })

  it('supports one-shot clipboard copy and explicit recovery discard', async () => {
    const first = createHarness()
    first.unbind()
    await startAndStop(first.service)

    await expect(first.service.copyRecovery()).resolves.toBe(true)
    expect(first.clipboard.writeText).toHaveBeenCalledWith('hello world')
    expect(first.service.getSnapshot().recoveryAvailable).toBe(false)
    await expect(first.service.copyRecovery()).resolves.toBe(false)

    const second = createHarness()
    second.unbind()
    await startAndStop(second.service)
    expect(second.service.getSnapshot().recoveryAvailable).toBe(true)

    await second.service.discard()
    expect(second.service.getSnapshot()).toEqual({ phase: 'idle', elapsedMs: 0, recoveryAvailable: false })
    expect(second.service.insertRecovery()).toBe('unavailable')
  })

  it('lets the scoped owner discard recovery without affecting a completed successful run', async () => {
    const recovered = createHarness()
    recovered.unbind()
    const recoveryRun = recovered.service.startScoped()
    await recoveryRun.result
    await recovered.service.stop()

    expect(recovered.service.getSnapshot()).toEqual({ phase: 'recovery', elapsedMs: 0, recoveryAvailable: true })
    await recoveryRun.cancel()
    expect(recovered.service.getSnapshot()).toEqual({ phase: 'idle', elapsedMs: 0, recoveryAvailable: false })
    expect(recovered.service.insertRecovery()).toBe('unavailable')
    expect(recovered.voice.discardSession).toHaveBeenCalledOnce()

    const completed = createHarness()
    const completedRun = completed.service.startScoped()
    await completedRun.result
    await completed.service.stop()
    expect(completed.service.getSnapshot()).toEqual({ phase: 'idle', elapsedMs: 0, recoveryAvailable: false })

    await completedRun.cancel()
    expect(completed.voice.discardSession).toHaveBeenCalledOnce()
    expect(completed.service.getSnapshot()).toEqual({ phase: 'idle', elapsedMs: 0, recoveryAvailable: false })
  })

  it('retires scoped ownership after recovery is explicitly inserted', async () => {
    const harness = createHarness()
    harness.unbind()
    const run = harness.service.startScoped()
    await run.result
    await harness.service.stop()

    harness.targetManager.bind({
      targetId: 'recovery-composer',
      owner: { closed: false } as Window,
      sourceEntityId: 'topic-b',
      captureReplaceRange: () => ({ from: 0, to: 0 }),
      replaceRange: vi.fn(() => true)
    })
    harness.targetManager.markCurrent('recovery-composer')
    const onChange = vi.fn()
    harness.service.subscribe(onChange)

    expect(harness.service.insertRecovery()).toBe('inserted')
    expect(onChange).toHaveBeenCalledOnce()
    await run.cancel()

    expect(onChange).toHaveBeenCalledOnce()
    expect(harness.voice.discardSession).toHaveBeenCalledOnce()
    expect(harness.service.getSnapshot()).toEqual({ phase: 'idle', elapsedMs: 0, recoveryAvailable: false })
  })

  it('does not let an older clipboard success consume an identical replacement recovery', async () => {
    const clipboardWrite = deferred<undefined>()
    const harness = createHarness()
    harness.unbind()
    const first = harness.service.startScoped()
    await first.result
    await harness.service.stop()
    harness.clipboard.writeText.mockReturnValueOnce(clipboardWrite.promise)
    const copying = harness.service.copyRecovery()

    const replacement = harness.service.startScoped()
    await replacement.result
    await harness.service.stop()
    expect(harness.service.getSnapshot()).toEqual({ phase: 'recovery', elapsedMs: 0, recoveryAvailable: true })

    clipboardWrite.resolve(undefined)
    await expect(copying).resolves.toBe(true)

    expect(harness.service.getSnapshot()).toEqual({ phase: 'recovery', elapsedMs: 0, recoveryAvailable: true })
    await replacement.cancel()
  })

  it('does not let an older clipboard failure replace a newer recording snapshot', async () => {
    const clipboardWrite = deferred<undefined>()
    const harness = createHarness()
    harness.unbind()
    const first = harness.service.startScoped()
    await first.result
    await harness.service.stop()
    harness.clipboard.writeText.mockReturnValueOnce(clipboardWrite.promise)
    const copying = harness.service.copyRecovery()

    const replacement = harness.service.startScoped()
    await replacement.result
    clipboardWrite.reject(new Error('late clipboard failure'))
    await expect(copying).resolves.toBe(false)

    expect(harness.service.getSnapshot()).toEqual({ phase: 'recording', elapsedMs: 0, recoveryAvailable: false })
    await replacement.cancel()
  })

  it('keeps successful ASR as recovery when captured insertion and post-ASR cleanup fail', async () => {
    const cleanup = deferred<void>()
    const harness = createHarness()
    harness.replaceRange.mockImplementationOnce(() => {
      throw new Error('target unmounted during insertion')
    })
    harness.voice.discardSession.mockReturnValueOnce(cleanup.promise)

    await harness.service.start()
    const stopping = harness.service.stop()
    await vi.waitFor(() => expect(harness.voice.discardSession).toHaveBeenCalledWith('session-1'))

    const active = (harness.service as unknown as { active?: { fileEntryId?: string } }).active
    expect(active?.fileEntryId).toBeUndefined()
    cleanup.reject({ reason: 'operation_failed' })
    await stopping
    expect(harness.service.getSnapshot()).toEqual({
      phase: 'recovery',
      elapsedMs: 0,
      recoveryAvailable: true,
      error: 'operation_failed'
    })

    await harness.service.retry()
    expect(harness.voice.retryTranscription).not.toHaveBeenCalled()
    await expect(harness.service.copyRecovery()).resolves.toBe(true)
    expect(harness.clipboard.writeText).toHaveBeenCalledWith('hello world')
  })
})

describe('selected microphone recording', () => {
  it('uses the exact selection and applies a changed preference only to the next recording', async () => {
    let deviceId: string | null = 'usb-1'
    const harness = createHarness({ readMicrophoneDeviceId: async () => deviceId })
    await harness.service.start()
    deviceId = 'usb-2'
    expect(harness.getUserMedia.mock.calls).toEqual([[{ audio: { deviceId: { exact: 'usb-1' } }, video: false }]])
    await harness.service.cancel()
    await harness.service.start()
    expect(harness.getUserMedia.mock.calls[1]).toEqual([{ audio: { deviceId: { exact: 'usb-2' } }, video: false }])
    await harness.service.teardown()
  })

  it('fails a disconnected microphone without transcribing partial audio', async () => {
    const harness = createHarness()
    await harness.service.start()
    const track = harness.stream.getTracks()[0]
    track.onended?.call(track, new Event('ended'))
    await vi.waitFor(() =>
      expect(harness.service.getSnapshot()).toMatchObject({ phase: 'failed', error: 'microphone_unavailable' })
    )
    expect(harness.voice.createRecording).not.toHaveBeenCalled()
    expect(harness.voice.transcribe).not.toHaveBeenCalled()
    harness.stream.getTracks().forEach((track) => expect(track.stop).toHaveBeenCalledOnce())
    await harness.service.teardown()
  })

  it('does not retry a missing selected microphone with the default input', async () => {
    const getUserMedia = vi.fn().mockRejectedValue(new DOMException('gone', 'NotFoundError'))
    const harness = createHarness({ readMicrophoneDeviceId: async () => 'removed', getUserMedia })
    await harness.service.start()
    expect(harness.service.getSnapshot()).toMatchObject({ phase: 'failed', error: 'microphone_unavailable' })
    expect(getUserMedia.mock.calls).toEqual([[{ audio: { deviceId: { exact: 'removed' } }, video: false }]])
    await harness.service.teardown()
  })
})

describe('missing speech resources for the recognition language', () => {
  const asset = { modelId: APPLE_ASR_MODEL_ID, language: 'zh-CN' }

  it('installs them and starts recording without another start request', async () => {
    const harness = createHarness()
    const install = deferred<void>()
    harness.voice.resolveTranscriptionPreferences.mockRejectedValueOnce({ reason: 'asset_required' })
    harness.voice.findInstallableTranscriptionAsset.mockResolvedValue(asset)
    harness.voice.installTranscriptionAsset.mockReturnValue(operation('install-1', 'request-install', install.promise))

    const started = harness.service.start()
    await vi.waitFor(() => expect(harness.service.getSnapshot()).toMatchObject({ phase: 'starting', preparing: true }))
    // The install can only be admitted once the first recording session has released the lease.
    expect(harness.voice.discardSession).toHaveBeenCalledExactlyOnceWith('session-1')
    expect(harness.voice.installTranscriptionAsset).toHaveBeenCalledExactlyOnceWith({ ...asset, source: 'dictation' })
    expect(harness.getUserMedia).not.toHaveBeenCalled()

    install.resolve()
    await started

    expect(harness.service.getSnapshot()).toMatchObject({ phase: 'recording' })
    expect(harness.service.getSnapshot().preparing).toBeUndefined()
    expect(harness.voice.startRecording).toHaveBeenCalledTimes(2)
    expect(harness.recorders).toHaveLength(1)
    await harness.service.stop()
    expect(harness.voice.transcribe).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session-2' }))
    expect(harness.replaceRange).toHaveBeenCalledExactlyOnceWith({ from: 2, to: 5 }, 'hello world')
  })

  it('reports a failed installation separately and leaves the next start usable', async () => {
    const harness = createHarness()
    harness.voice.resolveTranscriptionPreferences.mockRejectedValueOnce({ reason: 'asset_required' })
    harness.voice.findInstallableTranscriptionAsset.mockResolvedValue(asset)
    harness.voice.installTranscriptionAsset.mockReturnValueOnce(
      operation('install-1', 'request-install', Promise.reject({ reason: 'operation_failed' }))
    )

    await harness.service.start()

    expect(harness.service.getSnapshot()).toEqual({
      phase: 'failed',
      elapsedMs: 0,
      recoveryAvailable: false,
      error: 'preparation_failed'
    })
    expect(harness.voice.startRecording).toHaveBeenCalledOnce()
    expect(harness.getUserMedia).not.toHaveBeenCalled()

    await harness.service.start()
    expect(harness.service.getSnapshot().phase).toBe('recording')
    await harness.service.teardown()
  })

  it('names the locale limit instead of a general preparation failure', async () => {
    const harness = createHarness()
    harness.voice.resolveTranscriptionPreferences.mockRejectedValueOnce({ reason: 'asset_required' })
    harness.voice.findInstallableTranscriptionAsset.mockResolvedValue(asset)
    harness.voice.installTranscriptionAsset.mockReturnValueOnce(
      operation('install-1', 'request-install', Promise.reject({ reason: 'locale_limit_reached' }))
    )

    await harness.service.start()

    expect(harness.service.getSnapshot()).toEqual({
      phase: 'failed',
      elapsedMs: 0,
      recoveryAvailable: false,
      error: 'locale_limit_reached'
    })
    expect(harness.getUserMedia).not.toHaveBeenCalled()
  })

  it('starts recording when the resources became ready while the run was resolving', async () => {
    const harness = createHarness()
    harness.voice.resolveTranscriptionPreferences.mockRejectedValueOnce({ reason: 'asset_required' })
    harness.voice.findInstallableTranscriptionAsset.mockResolvedValue('ready')

    await harness.service.start()

    expect(harness.service.getSnapshot()).toMatchObject({ phase: 'recording' })
    expect(harness.voice.installTranscriptionAsset).not.toHaveBeenCalled()
    expect(harness.voice.startRecording).toHaveBeenCalledTimes(2)
    await harness.service.teardown()
  })

  it('checks readiness once more only, then reports the missing resources', async () => {
    const harness = createHarness()
    harness.voice.resolveTranscriptionPreferences.mockRejectedValue({ reason: 'asset_required' })
    harness.voice.findInstallableTranscriptionAsset.mockResolvedValue('ready')

    await harness.service.start()

    expect(harness.service.getSnapshot()).toMatchObject({ phase: 'failed', error: 'asset_required' })
    expect(harness.voice.findInstallableTranscriptionAsset).toHaveBeenCalledOnce()
    expect(harness.voice.startRecording).toHaveBeenCalledTimes(2)
    expect(harness.getUserMedia).not.toHaveBeenCalled()
  })

  it('keeps the requirement visible when the resources cannot be installed from the app', async () => {
    const harness = createHarness()
    harness.voice.resolveTranscriptionPreferences.mockRejectedValueOnce({ reason: 'asset_required' })

    await harness.service.start()

    expect(harness.service.getSnapshot()).toMatchObject({ phase: 'failed', error: 'asset_required' })
    expect(harness.voice.installTranscriptionAsset).not.toHaveBeenCalled()
    expect(harness.voice.discardSession).toHaveBeenCalledExactlyOnceWith('session-1')
  })

  it('stops after one installation when the resources are still reported missing', async () => {
    const harness = createHarness()
    harness.voice.resolveTranscriptionPreferences.mockRejectedValue({ reason: 'asset_required' })
    harness.voice.findInstallableTranscriptionAsset.mockResolvedValue(asset)

    await harness.service.start()

    expect(harness.service.getSnapshot()).toMatchObject({ phase: 'failed', error: 'asset_required' })
    expect(harness.voice.installTranscriptionAsset).toHaveBeenCalledOnce()
    expect(harness.voice.discardSession.mock.calls).toEqual([['session-1'], ['session-2']])
  })

  it('abandons the installation on cancel and never opens the microphone afterwards', async () => {
    const harness = createHarness()
    const install = deferred<void>()
    harness.voice.resolveTranscriptionPreferences.mockRejectedValueOnce({ reason: 'asset_required' })
    harness.voice.findInstallableTranscriptionAsset.mockResolvedValue(asset)
    harness.voice.installTranscriptionAsset.mockReturnValue(operation('install-1', 'request-install', install.promise))

    const started = harness.service.start()
    await vi.waitFor(() => expect(harness.service.getSnapshot().preparing).toBe(true))
    await harness.service.cancel()

    expect(harness.voice.discardSession).toHaveBeenLastCalledWith('install-1')
    expect(harness.service.getSnapshot()).toEqual({ phase: 'idle', elapsedMs: 0, recoveryAvailable: false })

    install.resolve()
    await started
    expect(harness.service.getSnapshot().phase).toBe('idle')
    expect(harness.voice.startRecording).toHaveBeenCalledOnce()
    expect(harness.getUserMedia).not.toHaveBeenCalled()
  })
})
