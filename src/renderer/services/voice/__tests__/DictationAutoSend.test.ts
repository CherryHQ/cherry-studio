import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { preferenceService } from '@renderer/data/PreferenceService'
import { FUNASR_MODEL_ID, QWEN3_ASR_MODEL_ID } from '@shared/ai/localVoice'
import type { SpeechPcmChunk } from '@shared/ai/voice'

import { DictationService } from '../DictationService'
import type { VoiceCommandEvent } from '../VoiceService'
import { VoiceTargetManager } from '../VoiceTargetManager'

type Recogniser = 'streamed' | 'recorded'
const RECOGNISERS: Recogniser[] = ['streamed', 'recorded']
const SILENCE_MS = 1500

class FakeMediaRecorder {
  state: RecordingState = 'inactive'
  ondataavailable: ((event: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  start() {
    this.state = 'recording'
  }
  stop() {
    this.state = 'inactive'
    this.onstop?.()
  }
}

const services: DictationService[] = []

/** The real service and target manager around a one-line composer, a scripted detector and a scripted recogniser. */
function harness(recogniser: Recogniser, { draft = '', sendable = true } = {}) {
  const streaming = recogniser === 'streamed'
  const modelId = streaming ? QWEN3_ASR_MODEL_ID : FUNASR_MODEL_ID
  const composer = { text: draft, sent: [] as string[] }
  const targets = new VoiceTargetManager()
  targets.bind({
    targetId: 'composer',
    sourceEntityId: 'topic',
    owner: { closed: false } as Window,
    captureReplaceRange: () => ({ from: composer.text.length, to: composer.text.length }),
    replaceRange: (_range, text) => {
      composer.text += text
      return true
    },
    ...(sendable && {
      submission: { captureDraft: () => composer.text, submit: () => composer.sent.push(composer.text) }
    })
  })
  targets.markCurrent('composer')

  const transcript = Promise.withResolvers<{ text: string }>()
  const retried = Promise.withResolvers<{ text: string }>()
  let command!: (event: VoiceCommandEvent) => void
  let activity = { heardSpeech: false, silenceMs: 0 }
  const detectActivity = vi.fn(async (_sessionId: string, _chunk: SpeechPcmChunk) => activity)
  const captures: Array<{ write: (chunk: SpeechPcmChunk) => Promise<void>; cancel: ReturnType<typeof vi.fn> }> = []
  const microphone = { getTracks: () => [], clone: () => microphone } as unknown as MediaStream
  const service = new DictationService({
    voice: {
      initialize: async () => {},
      readTranscriptionPreferenceInput: async () => ({ modelId }),
      resolveTranscriptionPreferences: async () => ({ modelId, ...(streaming && { streaming: true }) }),
      subscribeCommands: (listener) => {
        command = listener
        return () => {}
      },
      subscribeInterruptions: () => () => {},
      startRecording: () => ({ sessionId: 'session', requestId: 'admit', result: Promise.resolve() }),
      startStreamingTranscription: () => ({
        sessionId: 'session',
        requestId: 'request',
        ready: Promise.resolve(),
        result: transcript.promise,
        write: async () => {},
        finish: async () => {}
      }),
      createRecording: async () => ({ id: 'file' }),
      detectActivity,
      transcribe: () => ({ sessionId: 'session', requestId: 'request', result: transcript.promise }),
      retryTranscription: () => ({ sessionId: 'session', requestId: 'retry', result: retried.promise }),
      abortTranscription: async () => {},
      discardSession: async () => {}
    },
    targets,
    mediaDevices: { getUserMedia: async () => microphone },
    createMediaRecorder: () => new FakeMediaRecorder(),
    createPcmCapture: (write) => {
      const cancel = vi.fn(async () => {})
      captures.push({ write, cancel })
      return { start: async () => {}, stop: async () => 1600, cancel }
    },
    readMicrophoneDeviceId: async () => null
  })
  services.push(service)
  let startFrame = 0

  return {
    captures,
    composer,
    detectActivity,
    service,
    transcript,
    retried,
    interrupt: () => command({ type: 'command', sessionId: 'session', revision: 1, command: 'interrupt' }),
    phase: () => service.getSnapshot().phase,
    pending: () => service.getSnapshot().autoSendPending === true,
    async start(options?: { autoSend?: boolean }) {
      const run = service.startScoped(options)
      await run.result
      // Automatic sending is armed beside the dictation, never in its way.
      await new Promise((resolve) => setTimeout(resolve))
      return run
    },
    /** The next 100 ms of audio, and what the detector makes of it. */
    async hear(next: { heardSpeech: boolean; silenceMs: number }) {
      activity = next
      await captures.at(-1)?.write({ startFrame, samples: new Float32Array(1600) })
      startFrame += 1600
      await new Promise((resolve) => setTimeout(resolve))
    }
  }
}

const settled = (h: ReturnType<typeof harness>) => vi.waitFor(() => expect(h.phase()).toBe('idle'))
const PAUSED = { heardSpeech: true, silenceMs: SILENCE_MS }

describe('sending a dictation when the speaker stops', () => {
  beforeEach(async () => {
    Blob.prototype.arrayBuffer ??= async () => new ArrayBuffer(0)
    await preferenceService.set('feature.voice.recognition.model_id', '')
    await preferenceService.set('feature.voice.dictation.auto_send_enabled', true)
    await preferenceService.set('feature.voice.dictation.auto_send_silence_ms', SILENCE_MS)
  })
  afterEach(async () => {
    await Promise.all(services.splice(0).map((service) => service.teardown()))
    await preferenceService.set('feature.voice.dictation.auto_send_enabled', false)
  })

  it.each(RECOGNISERS)('sends the final text of a %s dictation once, together with the draft', async (recogniser) => {
    const h = harness(recogniser, { draft: 'Note: ' })
    await h.start()
    await h.hear({ heardSpeech: true, silenceMs: 0 })
    expect(h.pending()).toBe(false)
    await h.hear({ heardSpeech: true, silenceMs: SILENCE_MS - 1 })
    expect(h.phase()).toBe('recording')
    expect(h.pending()).toBe(true)

    await h.hear(PAUSED)
    await vi.waitFor(() => expect(h.phase()).toBe('transcribing'))
    expect(h.composer.sent).toEqual([])
    expect(h.pending()).toBe(true)
    await h.hear(PAUSED)
    h.transcript.resolve({ text: 'buy milk' })

    await settled(h)
    expect(h.composer.sent).toEqual(['Note: buy milk'])
    h.captures.forEach(({ cancel }) => expect(cancel).toHaveBeenCalled())
  })

  it.each(RECOGNISERS)('leaves a %s dictation to the user while the setting is off', async (recogniser) => {
    await preferenceService.set('feature.voice.dictation.auto_send_enabled', false)
    const h = harness(recogniser)
    await h.start()
    await h.hear(PAUSED)
    expect(h.phase()).toBe('recording')
    expect(h.detectActivity).not.toHaveBeenCalled()
    // Only a streamed dictation reads PCM; a recorded one must not open a second capture.
    expect(h.captures).toHaveLength(recogniser === 'streamed' ? 1 : 0)

    void h.service.stop()
    h.transcript.resolve({ text: 'buy milk' })
    await settled(h)
    expect(h.composer).toEqual({ text: 'buy milk', sent: [] })
  })

  it('keeps recording when the speaker goes on after a short pause', async () => {
    const h = harness('streamed')
    await h.start()
    await h.hear({ heardSpeech: true, silenceMs: 900 })
    expect(h.pending()).toBe(true)
    await h.hear({ heardSpeech: true, silenceMs: 0 })
    expect(h.pending()).toBe(false)
    expect(h.phase()).toBe('recording')
  })

  it('waits for speech before it counts silence', async () => {
    const h = harness('streamed')
    await h.start()
    await h.hear({ heardSpeech: false, silenceMs: 60_000 })
    expect(h.phase()).toBe('recording')
    expect(h.pending()).toBe(false)
  })

  it.each(['', '  ', '。'])('sends nothing when the final text is %j', async (text) => {
    const h = harness('streamed', { draft: 'kept' })
    await h.start()
    await h.hear(PAUSED)
    h.transcript.resolve({ text })
    await settled(h)
    expect(h.composer.sent).toEqual([])
  })

  it('goes on until the user stops it once the draft was edited', async () => {
    const h = harness('streamed')
    await h.start()
    h.composer.text = 'typed '
    await h.hear(PAUSED)
    expect(h.phase()).toBe('recording')
    expect(h.pending()).toBe(false)

    void h.service.stop()
    h.transcript.resolve({ text: 'spoken' })
    await settled(h)
    expect(h.composer).toEqual({ text: 'typed spoken', sent: [] })
  })

  it('inserts without sending when the draft is edited while the text is being finished', async () => {
    const h = harness('streamed')
    await h.start()
    await h.hear(PAUSED)
    await vi.waitFor(() => expect(h.phase()).toBe('transcribing'))
    h.composer.text = 'typed '
    h.transcript.resolve({ text: 'spoken' })
    await settled(h)
    expect(h.composer).toEqual({ text: 'typed spoken', sent: [] })
  })

  it.each(RECOGNISERS)('leaves a %s dictation to the user once the setting is turned off', async (recogniser) => {
    const h = harness(recogniser)
    await h.start()
    await h.hear({ heardSpeech: true, silenceMs: 900 })
    expect(h.pending()).toBe(true)

    await preferenceService.set('feature.voice.dictation.auto_send_enabled', false)
    expect(h.pending()).toBe(false)
    await h.hear(PAUSED)
    expect(h.phase()).toBe('recording')
    // Turning it on again is for the next dictation.
    await preferenceService.set('feature.voice.dictation.auto_send_enabled', true)
    await h.hear(PAUSED)
    expect(h.phase()).toBe('recording')

    void h.service.stop()
    h.transcript.resolve({ text: 'spoken' })
    await settled(h)
    expect(h.composer).toEqual({ text: 'spoken', sent: [] })
  })

  it('inserts without sending when the setting is turned off while the text is being finished', async () => {
    const h = harness('streamed')
    await h.start()
    await h.hear(PAUSED)
    await vi.waitFor(() => expect(h.phase()).toBe('transcribing'))
    await preferenceService.set('feature.voice.dictation.auto_send_enabled', false)
    expect(h.pending()).toBe(false)
    h.transcript.resolve({ text: 'spoken' })
    await settled(h)
    expect(h.composer).toEqual({ text: 'spoken', sent: [] })
  })

  it('does not listen for pauses when the setting is turned off just as the dictation starts', async () => {
    const get = vi.mocked(preferenceService.get)
    const read = get.getMockImplementation()!
    const silence = Promise.withResolvers<number>()
    get.mockImplementation((key) =>
      key === 'feature.voice.dictation.auto_send_silence_ms' ? silence.promise : read(key)
    )
    try {
      const h = harness('streamed')
      await h.start()
      await preferenceService.set('feature.voice.dictation.auto_send_enabled', false)
      silence.resolve(SILENCE_MS)
      await new Promise((resolve) => setTimeout(resolve))
      await h.hear(PAUSED)
      expect(h.phase()).toBe('recording')
      expect(h.detectActivity).not.toHaveBeenCalled()
    } finally {
      get.mockImplementation(read)
    }
  })

  it('inserts without sending when the user stops during the pause', async () => {
    const h = harness('streamed')
    await h.start()
    await h.hear({ heardSpeech: true, silenceMs: 900 })
    void h.service.stop()
    expect(h.pending()).toBe(false)
    h.transcript.resolve({ text: 'spoken' })
    await settled(h)
    expect(h.composer).toEqual({ text: 'spoken', sent: [] })
  })

  it('drops the text when the user cancels before it is sent', async () => {
    const h = harness('streamed')
    await h.start()
    await h.hear(PAUSED)
    await vi.waitFor(() => expect(h.phase()).toBe('transcribing'))
    await h.service.cancel()
    h.transcript.resolve({ text: 'spoken' })
    await new Promise((resolve) => setTimeout(resolve))
    expect(h.composer).toEqual({ text: '', sent: [] })
  })

  it('only fills in text where the target does not send', async () => {
    const h = harness('streamed', { sendable: false })
    await h.start()
    await h.hear(PAUSED)
    expect(h.phase()).toBe('recording')
    expect(h.detectActivity).not.toHaveBeenCalled()
  })

  it('leaves press-and-hold alone until it becomes hands-free', async () => {
    const h = harness('streamed')
    const run = await h.start({ autoSend: false })
    await h.hear(PAUSED)
    expect(h.phase()).toBe('recording')

    run.allowAutoSend()
    await new Promise((resolve) => setTimeout(resolve))
    await h.hear(PAUSED)
    h.transcript.resolve({ text: 'spoken' })
    await settled(h)
    expect(h.composer.sent).toEqual(['spoken'])
  })

  it.each(RECOGNISERS)('keeps a %s dictation going when pause detection fails', async (recogniser) => {
    const h = harness(recogniser)
    h.detectActivity.mockRejectedValue(new Error('no detector'))
    await h.start()
    await h.hear(PAUSED)
    await h.hear(PAUSED)
    expect(h.phase()).toBe('recording')
    expect(h.detectActivity).toHaveBeenCalledOnce()

    void h.service.stop()
    h.transcript.resolve({ text: 'spoken' })
    await settled(h)
    expect(h.composer).toEqual({ text: 'spoken', sent: [] })
  })

  it('does not send text the user had to ask for again', async () => {
    const h = harness('recorded')
    await h.start()
    await h.hear(PAUSED)
    h.transcript.reject({ reason: 'worker_crashed' })
    await vi.waitFor(() => expect(h.phase()).toBe('failed'))
    void h.service.retry()
    await vi.waitFor(() => expect(h.phase()).toBe('transcribing'))
    expect(h.pending()).toBe(false)
    h.retried.resolve({ text: 'spoken' })
    await settled(h)
    expect(h.composer).toEqual({ text: 'spoken', sent: [] })
  })

  it('does not send once the screen was locked', async () => {
    const h = harness('recorded')
    await h.start()
    await h.hear(PAUSED)
    await vi.waitFor(() => expect(h.phase()).toBe('transcribing'))
    h.interrupt()
    h.transcript.resolve({ text: 'spoken' })
    await settled(h)
    expect(h.composer).toEqual({ text: 'spoken', sent: [] })
  })

  it('holds a stored pause to the supported range', async () => {
    await preferenceService.set('feature.voice.dictation.auto_send_silence_ms', 10)
    const h = harness('streamed')
    await h.start()
    await h.hear({ heardSpeech: true, silenceMs: 900 })
    expect(h.phase()).toBe('recording')
  })
})
