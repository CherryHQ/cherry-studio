import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

import { preferenceService } from '@renderer/data/PreferenceService'
import { QWEN3_ASR_MODEL_ID } from '@shared/ai/localVoice'
import type { TranscriptRevision } from '@shared/ai/voice'

import { DictationService } from '../DictationService'
import type { StreamingTranscription, VoiceCommandEvent } from '../VoiceService'
import type { CapturedVoiceTarget, VoiceTranscriptPreview } from '../VoiceTargetManager'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
beforeEach(async () => {
  await preferenceService.set('feature.voice.recognition.model_id', '')
})

const services: DictationService[] = []
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.teardown()))
})

function harness(
  mediaDevices?: Pick<MediaDevices, 'getUserMedia'>,
  target?: { showsPreview: boolean; insert?: 'inserted' | 'unavailable' }
) {
  const binding: CapturedVoiceTarget = {
    targetId: 'composer',
    owner: { closed: false } as Window,
    sourceEntityId: 'topic-a',
    bindingToken: Symbol('composer')
  }
  const targetEvents: Array<['preview', VoiceTranscriptPreview | null] | ['insert', string]> = []
  const result = deferred<{ text: string }>()
  const tail = deferred<number>()
  let revision!: (value: TranscriptRevision) => void
  let command!: (event: VoiceCommandEvent) => void
  const inserted: string[] = []
  const operation: StreamingTranscription = {
    sessionId: 'session',
    requestId: 'request',
    ready: Promise.resolve(),
    result: result.promise,
    write: async () => {},
    finish: vi.fn(async () => {})
  }
  const capture = {
    analyser: undefined,
    start: vi.fn(async () => {}),
    stop: () => tail.promise,
    cancel: vi.fn(async () => {})
  }
  const service = new DictationService({
    voice: {
      initialize: async () => {},
      readTranscriptionPreferenceInput: async () => ({ modelId: QWEN3_ASR_MODEL_ID }),
      resolveTranscriptionPreferences: async () => ({ modelId: QWEN3_ASR_MODEL_ID, streaming: true }),
      subscribeCommands: (listener) => {
        command = listener
        return () => {}
      },
      subscribeInterruptions: () => () => {},
      startRecording: () => ({ sessionId: 'session', requestId: 'admit', result: Promise.resolve() }),
      startStreamingTranscription: (_input, listener) => {
        revision = listener
        return operation
      },
      createRecording: async () => {
        throw new Error('Unexpected recorded-file path')
      },
      detectActivity: () => {
        throw new Error('Unexpected pause detection')
      },
      transcribe: () => {
        throw new Error('Unexpected complete transcription')
      },
      retryTranscription: () => {
        throw new Error('Unexpected retry')
      },
      abortTranscription: async () => {
        result.reject({ reason: 'aborted' })
      },
      discardSession: async () => {}
    },
    targets: {
      captureCurrent: () => (target ? binding : null),
      insert: (_binding, text) => {
        if (target) targetEvents.push(['insert', text])
        return target?.insert ?? 'unavailable'
      },
      preview: (_binding, preview) => {
        targetEvents.push(['preview', preview])
        return target?.showsPreview ? 'shown' : 'unavailable'
      },
      captureDraft: () => null,
      submit: () => {
        throw new Error('Unexpected submission')
      },
      insertIntoCurrent: (text) => {
        inserted.push(text)
        return 'inserted'
      }
    },
    ...(mediaDevices ? { mediaDevices } : { createPcmCapture: () => capture }),
    readMicrophoneDeviceId: async () => null
  })
  services.push(service)
  return {
    service,
    operation,
    result,
    tail,
    capture,
    inserted,
    targetEvents,
    revise: (value: TranscriptRevision) => revision(value),
    interrupt: () => command({ type: 'command', sessionId: 'session', revision: 1, command: 'interrupt' })
  }
}

describe('streaming dictation lifecycle', () => {
  it.each(['timer', 'manual stop', 'worklet'])(
    'finishes dictation at the recording limit with %s first',
    async (first) => {
      const port = { onmessage: vi.fn<(event: MessageEvent) => void>(), postMessage: vi.fn(), close: vi.fn() }
      const graphNode = { connect: vi.fn(), disconnect: vi.fn() }
      vi.stubGlobal(
        'AudioContext',
        class {
          sampleRate = 16000
          audioWorklet = { addModule: vi.fn() }
          createAnalyser = () => graphNode
          createMediaStreamSource = () => graphNode
          suspend = vi.fn()
          resume = vi.fn()
          close = vi.fn().mockResolvedValue(undefined)
        }
      )
      vi.stubGlobal(
        'AudioWorkletNode',
        class {
          port = port
          connect = graphNode.connect
          disconnect = graphNode.disconnect
        }
      )
      vi.useFakeTimers()
      try {
        const h = harness({ getUserMedia: async () => ({ getTracks: () => [] }) as unknown as MediaStream })
        vi.mocked(h.operation.finish).mockImplementation(async () => {
          h.result.resolve({ text: 'Completed dictation.' })
        })
        await h.service.start()
        if (first === 'timer') {
          await vi.advanceTimersByTimeAsync(300_000)
        } else if (first === 'manual stop') {
          void h.service.stop()
        }
        expect(h.service.getSnapshot().phase).toBe(first === 'worklet' ? 'recording' : 'stopping')
        port.onmessage(new MessageEvent('message', { data: { type: 'limit', frames: 4_800_000 } }))
        await vi.advanceTimersByTimeAsync(5_000)
        expect(h.service.getSnapshot()).toMatchObject({ phase: 'recovery', recoveryAvailable: true })
        expect(h.operation.finish).toHaveBeenCalledExactlyOnceWith(4_800_000)
      } finally {
        vi.useRealTimers()
        vi.unstubAllGlobals()
      }
    }
  )

  it('cancels PCM on Off without waiting for a final transcript', async () => {
    const h = harness()
    await h.service.start()
    await preferenceService.set('feature.voice.recognition.model_id', 'off')
    await vi.waitFor(() => expect(h.service.getSnapshot().phase).toBe('idle'))
    expect(h.capture.cancel).toHaveBeenCalled()
    expect(h.operation.finish).not.toHaveBeenCalled()
    h.revise({ revision: 10, text: 'late', provisionalStart: 4, final: true })
    expect(h.service.insertRecovery()).toBe('unavailable')
    expect(h.inserted).toEqual([])
    await preferenceService.set('feature.voice.recognition.model_id', '')
  })

  it('replaces hypotheses but submits only the completed result after tail drain', async () => {
    const h = harness()
    const run = h.service.startScoped()
    await run.result
    h.revise({ revision: 2, text: '你好世界', provisionalStart: 2, final: false })
    h.revise({ revision: 1, text: 'stale', provisionalStart: 0, final: false })
    expect(h.service.getSnapshot().transcript?.text).toBe('你好世界')
    h.revise({ revision: 3, text: '您好世界', provisionalStart: 4, final: true })
    expect(h.service.getSnapshot().phase).toBe('recording')
    expect(h.service.getSnapshot().recoveryAvailable).toBe(false)
    const stopping = run.stop()
    expect(h.operation.finish).not.toHaveBeenCalled()
    h.tail.resolve(1731)
    await vi.waitFor(() => expect(h.operation.finish).toHaveBeenCalledWith(1731))
    expect(h.service.getSnapshot().phase).toBe('transcribing')
    h.result.resolve({ text: '您好世界。' })
    await stopping
    expect(h.service.getSnapshot().phase).toBe('recovery')
    expect(h.service.insertRecovery()).toBe('inserted')
    expect(h.service.insertRecovery()).toBe('unavailable')
    expect(h.inserted).toEqual(['您好世界。'])
  })

  it('cancels on lock interruption and ignores late final text', async () => {
    const h = harness()
    await h.service.start()
    h.interrupt()
    await vi.waitFor(() => expect(h.service.getSnapshot().phase).toBe('idle'))
    h.revise({ revision: 10, text: 'late', provisionalStart: 4, final: true })
    expect(h.service.getSnapshot().transcript).toBeUndefined()
    expect(h.service.insertRecovery()).toBe('unavailable')
    expect(h.capture.cancel).toHaveBeenCalled()
  })

  it('releases capture after inference failure and offers no recorded-file retry', async () => {
    const h = harness()
    await h.service.start()
    h.result.reject({ reason: 'worker_crashed' })
    await vi.waitFor(() => expect(h.service.getSnapshot()).toMatchObject({ phase: 'failed', error: 'worker_crashed' }))
    expect(h.service.getSnapshot().retryAvailable).toBeUndefined()
    expect(h.capture.cancel).toHaveBeenCalled()
  })

  it('previews each revision in the target and commits only the completed transcript', async () => {
    const h = harness(undefined, { showsPreview: true, insert: 'inserted' })
    const run = h.service.startScoped()
    await run.result
    h.revise({ revision: 1, text: '你好', provisionalStart: 0, final: false })
    h.revise({ revision: 2, text: '你好世界', provisionalStart: 2, final: false })
    h.revise({ revision: 1, text: 'stale', provisionalStart: 0, final: false })

    expect(h.targetEvents).toEqual([
      ['preview', { text: '你好', provisionalStart: 0 }],
      ['preview', { text: '你好世界', provisionalStart: 2 }]
    ])
    expect(h.service.getSnapshot()).toMatchObject({ transcript: { text: '你好世界' }, transcriptInTarget: true })

    const stopping = run.stop()
    h.tail.resolve(1731)
    await vi.waitFor(() => expect(h.operation.finish).toHaveBeenCalledWith(1731))
    h.result.resolve({ text: '你好，世界。' })
    await stopping

    expect(h.targetEvents.slice(2)).toEqual([
      ['preview', null],
      ['insert', '你好，世界。']
    ])
    expect(h.service.getSnapshot()).toMatchObject({ phase: 'idle', recoveryAvailable: false })
  })

  it.each([
    ['the target showed them', true],
    ['other displays showed them', false]
  ])('withdraws words the recogniser revoked when %s', async (_name, showsPreview) => {
    const h = harness(undefined, { showsPreview, insert: 'inserted' })
    const run = h.service.startScoped()
    await run.result
    h.revise({ revision: 1, text: 'um', provisionalStart: 0, final: false })
    expect(h.service.getSnapshot().transcript?.text).toBe('um')

    h.revise({ revision: 2, text: '', provisionalStart: 0, final: false })

    expect(h.targetEvents.at(-1)).toEqual(['preview', { text: '', provisionalStart: 0 }])
    expect(h.service.getSnapshot().phase).toBe('recording')
    expect(h.service.getSnapshot()).not.toHaveProperty('transcript')
    expect(h.service.getSnapshot()).not.toHaveProperty('transcriptInTarget')
    h.revise({ revision: 1, text: 'um', provisionalStart: 0, final: false })
    expect(h.service.getSnapshot()).not.toHaveProperty('transcript')

    h.revise({ revision: 3, text: 'hello', provisionalStart: 0, final: false })
    expect(h.service.getSnapshot().transcript?.text).toBe('hello')
    await run.cancel()
  })

  it('removes the preview without committing it when dictation is cancelled', async () => {
    const h = harness(undefined, { showsPreview: true, insert: 'inserted' })
    const run = h.service.startScoped()
    await run.result
    h.revise({ revision: 1, text: 'draft words', provisionalStart: 0, final: false })

    await run.cancel()
    h.revise({ revision: 2, text: 'late words', provisionalStart: 0, final: true })

    expect(h.targetEvents).toEqual([
      ['preview', { text: 'draft words', provisionalStart: 0 }],
      ['preview', null]
    ])
    expect(h.service.getSnapshot().phase).toBe('idle')
  })

  it('removes the preview without committing it when recognition fails', async () => {
    const h = harness(undefined, { showsPreview: true, insert: 'inserted' })
    await h.service.start()
    h.revise({ revision: 1, text: 'draft words', provisionalStart: 0, final: false })

    h.result.reject({ reason: 'worker_crashed' })
    await vi.waitFor(() => expect(h.service.getSnapshot()).toMatchObject({ phase: 'failed', error: 'worker_crashed' }))

    expect(h.targetEvents).toEqual([
      ['preview', { text: 'draft words', provisionalStart: 0 }],
      ['preview', null]
    ])
  })

  it('keeps the transcript for other displays when the target cannot preview it', async () => {
    const h = harness(undefined, { showsPreview: false, insert: 'inserted' })
    const run = h.service.startScoped()
    await run.result
    h.revise({ revision: 1, text: 'hello', provisionalStart: 0, final: false })

    const snapshot = h.service.getSnapshot()
    expect(snapshot.transcript?.text).toBe('hello')
    expect(snapshot.transcriptInTarget).toBeUndefined()

    const stopping = run.stop()
    h.tail.resolve(100)
    await vi.waitFor(() => expect(h.operation.finish).toHaveBeenCalled())
    h.result.resolve({ text: 'Hello.' })
    await stopping

    expect(h.targetEvents).toEqual([
      ['preview', { text: 'hello', provisionalStart: 0 }],
      ['insert', 'Hello.']
    ])
  })
})
