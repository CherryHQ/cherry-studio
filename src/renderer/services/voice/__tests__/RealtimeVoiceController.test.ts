import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { preferenceService } from '@renderer/data/PreferenceService'
import i18n from '@renderer/i18n/resolver'
import type { SpeechPcmChunk, VoiceRealtimeEvent } from '@shared/ai/voice'
import { createUniqueModelId } from '@shared/data/types/model'
import { voiceRequestSchemas } from '@shared/ipc/schemas/voice'

import { createAnalyserLevelReader, rmsToNormalizedLevel } from '../realtimeAudio'
import { RealtimeVoiceController } from '../RealtimeVoiceController'

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  replaceInput: vi.fn(),
  startWithStream: vi.fn<() => Promise<void>>(async () => undefined),
  elementSetSinkId: vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined),
  on: vi.fn(),
  write: undefined as ((chunk: SpeechPcmChunk) => Promise<void>) | undefined
}))

vi.mock('@renderer/ipc', () => ({ ipcApi: { request: mocks.request, on: mocks.on } }))
vi.mock('../PcmCapture', () => ({
  PcmCapture: class {
    analyser = {}
    constructor(write: (chunk: SpeechPcmChunk) => Promise<void>) {
      mocks.write = write
    }
    startWithStream() {
      return mocks.startWithStream()
    }
    replaceInput = mocks.replaceInput
    async cancel() {}
  }
}))

class Track extends EventTarget {
  enabled = true
  readyState = 'live'
  stop = vi.fn()
}

class Stream {
  readonly track = new Track()
  constructor(readonly kind: 'audio' | 'video') {}
  getTracks = () => [this.track]
  getAudioTracks = () => (this.kind === 'audio' ? [this.track] : [])
  getVideoTracks = () => (this.kind === 'video' ? [this.track] : [])
}

class AudioGraph {
  static latest: AudioGraph
  static count = 0
  constructor() {
    AudioGraph.latest = this
    AudioGraph.count += 1
  }
  static sources: Array<{ stop: ReturnType<typeof vi.fn>; onended?: () => void }> = []
  destination = {}
  currentTime = 1
  resume = vi.fn(async () => undefined)
  close = vi.fn(async () => undefined)
  setSinkId = vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined)
  gain = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }
  createGain = () => this.gain
  createAnalyser = () => ({ connect: vi.fn(), disconnect: vi.fn() })
  createMediaStreamSource = this.createAnalyser
  createBuffer = (_channels: number, length: number, rate: number) => ({
    duration: length / rate,
    getChannelData: () => new Float32Array(length)
  })
  createBufferSource() {
    const source = { connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn() }
    AudioGraph.sources.push(source)
    return source
  }
}

class Channel extends EventTarget {
  readyState = 'connecting'
  messages: unknown[] = []
  send = (value: string) => this.messages.push(JSON.parse(value))
  close = vi.fn()
  receive(value: unknown) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }))
  }
}

class Peer extends EventTarget {
  static latest: Peer
  connectionState = 'new'
  iceConnectionState = 'new'
  channel = new Channel()
  replaceTrack = vi.fn(async () => undefined)
  addTrack = vi.fn(() => ({ replaceTrack: this.replaceTrack }))
  createDataChannel = vi.fn(() => this.channel)
  close = vi.fn()
  createOffer = async () => ({ type: 'offer', sdp: 'local-offer' })
  setLocalDescription = vi.fn(async () => undefined)
  setRemoteDescription = vi.fn(async () => {
    this.connectionState = 'connected'
    this.iceConnectionState = 'connected'
    this.dispatchEvent(new Event('connectionstatechange'))
    this.channel.readyState = 'open'
    this.channel.dispatchEvent(new Event('open'))
  })
  constructor() {
    super()
    Peer.latest = this
  }
}

const modelId = createUniqueModelId('openai', 'gpt-realtime')
const getUserMedia = vi.fn()
let mic = new Stream('audio')
let sessionId: string
let handleEvent: (payload: { sessionId: string; event: VoiceRealtimeEvent }) => void
let controller: RealtimeVoiceController

function emit(event: VoiceRealtimeEvent) {
  handleEvent({ sessionId, event })
}

beforeEach(async () => {
  await preferenceService.setMultiple({
    'feature.voice.realtime.language': '',
    'feature.voice.realtime.vad_eagerness': 'low',
    'feature.voice.realtime.noise_reduction': 'far_field'
  })
  vi.stubGlobal('AudioContext', AudioGraph)
  vi.stubGlobal('RTCPeerConnection', Peer)
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined)
  Object.defineProperty(HTMLMediaElement.prototype, 'setSinkId', {
    configurable: true,
    writable: true,
    value: mocks.elementSetSinkId
  })
  mocks.elementSetSinkId.mockReset().mockResolvedValue(undefined)
  mocks.startWithStream.mockReset().mockResolvedValue(undefined)
  AudioGraph.count = 0
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } })
  mic = new Stream('audio')
  getUserMedia.mockReset().mockResolvedValue(mic)
  mocks.request.mockReset().mockImplementation(async (name, input) => {
    if (name === 'ai.voice.realtime.start') {
      sessionId = input.sessionId
      return { sessionId, transport: 'ws' }
    }
    return undefined
  })
  mocks.on.mockReset().mockImplementation((_name, listener) => {
    handleEvent = listener
    return vi.fn()
  })
  mic.track.stop.mockClear()
  mocks.replaceInput.mockClear()
  AudioGraph.sources = []
  controller = new RealtimeVoiceController()
})

afterEach(async () => {
  await controller.end()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('RealtimeVoiceController', () => {
  it('resolves realtime settings at call start and lets explicit overrides take precedence', async () => {
    const start = voiceRequestSchemas['ai.voice.realtime.start'].input
    await controller.start({ modelId })
    expect(start.parse(mocks.request.mock.calls.at(-1)![1])).toMatchObject({
      language: Intl.getCanonicalLocales(i18n.resolvedLanguage ?? i18n.language)[0],
      vadEagerness: 'low',
      noiseReduction: 'far_field'
    })
    await controller.end()
    await controller.start({ modelId, language: 'auto', vadEagerness: 'high', noiseReduction: 'near_field' })
    const explicit = start.parse(mocks.request.mock.calls.at(-1)![1])
    expect(explicit.language).toBeUndefined()
    expect(explicit).toMatchObject({ vadEagerness: 'high', noiseReduction: 'near_field' })
    expect(start.safeParse({ ...explicit, vadEagerness: 'invalid' }).success).toBe(false)
    expect(start.safeParse({ ...explicit, noiseReduction: 'invalid' }).success).toBe(false)
    await controller.end()
    await preferenceService.set('feature.voice.realtime.language', 'de-DE')
    await controller.start({ modelId })
    expect(start.parse(mocks.request.mock.calls.at(-1)![1]).language).toBe('de-DE')
  })

  it('signals a mic pause just once and resumes capture without ending the call', async () => {
    await controller.start({ modelId })
    controller.setMuted(true)
    controller.setMuted(true)
    await mocks.write?.({ startFrame: 0, samples: new Float32Array([1]) })
    controller.setMuted(false)
    await mocks.write?.({ startFrame: 1, samples: new Float32Array([1]) })
    const audio = voiceRequestSchemas['ai.voice.realtime.audio'].input
    expect(
      mocks.request.mock.calls
        .filter(([name]) => name === 'ai.voice.realtime.audio')
        .map(([, input]) => audio.parse(input))
    ).toEqual([
      { sessionId, audioStreamEnd: true },
      { sessionId, pcm16: Uint8Array.of(255, 127) }
    ])
  })

  it('keeps one assistant turn across final corrections, interruption, and late user text', async () => {
    await controller.start({ modelId })
    emit({ type: 'input_committed', itemId: 'input' })
    const assistant = { type: 'assistant_transcript', responseId: 'response', itemId: 'output', final: true } as const
    emit({ ...assistant, fullText: 'First' })
    emit({ ...assistant, fullText: 'First answer' })
    emit({ type: 'barge_in', generation: 1, responseId: 'response' })
    emit({ type: 'turn_complete', responseId: 'response' })
    emit({ type: 'user_transcript', itemId: 'input', text: 'First question', final: true })
    expect(controller.getSnapshot().turns).toMatchObject([
      { id: 'input', role: 'user', text: 'First question' },
      { id: 'response', role: 'assistant', text: 'First answer', interrupted: true }
    ])
  })

  it('keeps a partial microphone transcript before a reply that finishes first', async () => {
    await controller.start({ modelId })
    emit({ type: 'user_transcript', text: 'Which', final: false })
    emit({ type: 'assistant_transcript', fullText: 'Thursday', final: true })
    emit({ type: 'user_transcript', text: 'Which day?', final: true })
    emit({ type: 'turn_complete' })
    expect(controller.getSnapshot().turns.map((turn) => turn.text)).toEqual(['Which day?', 'Thursday'])
  })

  it('flushes only locally playing socket audio after generation ends, without rewriting the completed turn', async () => {
    await controller.start({ modelId })
    emit({ type: 'phase', phase: 'speaking' })
    emit({ type: 'assistant_transcript', responseId: 'r1', fullText: 'Complete', final: true })
    emit({ type: 'audio', generation: 0, sampleRate: 24000, samples: new Float32Array(2400) })
    emit({ type: 'turn_complete', responseId: 'r1' })
    emit({ type: 'phase', phase: 'listening' })
    AudioGraph.latest.currentTime = 1.05
    emit({ type: 'speech_started', truncateItemId: 'item' })
    emit({ type: 'speech_started', truncateItemId: 'item' })
    await vi.waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith('ai.voice.realtime.interrupt', {
        sessionId,
        truncateItemId: 'item',
        audioEndMs: 50
      })
    )
    expect(mocks.request.mock.calls.filter(([name]) => name === 'ai.voice.realtime.interrupt')).toHaveLength(1)
    expect(AudioGraph.sources[0].stop).toHaveBeenCalledOnce()
    expect(controller.getSnapshot().turns[0].interrupted).toBeUndefined()
  })

  it('releases one socket announcement only after speech, generation and queued audio have finished', async () => {
    await controller.start({ modelId, topicId: 'agent-session:queued' })
    const announcements = () => mocks.request.mock.calls.filter(([, input]) => input.action === 'announce')
    emit({ type: 'speech_started' })
    emit({ type: 'work_update', status: 'success', summary: 'first', announce: true })
    emit({ type: 'phase', phase: 'listening' })
    expect(announcements()).toHaveLength(0)
    emit({ type: 'phase', phase: 'thinking' })
    emit({ type: 'work_update', status: 'success', summary: 'last', announce: true })
    emit({ type: 'phase', phase: 'speaking' })
    emit({ type: 'audio', generation: 0, sampleRate: 24000, samples: new Float32Array(2400) })
    emit({ type: 'turn_complete' })
    emit({ type: 'phase', phase: 'listening' })
    await Promise.resolve()
    expect(announcements()).toHaveLength(0)
    AudioGraph.sources[0].onended?.()
    emit({ type: 'phase', phase: 'listening' })
    await Promise.resolve()
    const work = voiceRequestSchemas['ai.voice.realtime.work'].input
    expect(announcements().map(([, input]) => work.parse(input))).toEqual([
      { sessionId, action: 'announce', update: { status: 'success', summary: 'last' } }
    ])
    expect(controller.getSnapshot().turns).toEqual([])
  })

  it('accepts the next audio after an idle manual interrupt is confirmed', async () => {
    await controller.start({ modelId })
    await controller.interrupt()
    emit({ type: 'barge_in', generation: 1 })
    emit({ type: 'audio', generation: 1, sampleRate: 24000, samples: new Float32Array(2400) })
    expect(AudioGraph.sources).toHaveLength(1)
    expect(controller.getSnapshot().turns).toEqual([])
  })

  it('uses PCM IPC for the mic, flushes interrupted output and ends with transcript text', async () => {
    await controller.start({ modelId })
    const state = controller.getSnapshot()
    expect(state).toMatchObject({ phase: 'listening', transport: 'ws' })
    await mocks.write?.({ startFrame: 0, samples: new Float32Array([-1, 0.5]) })
    expect(mocks.request).toHaveBeenCalledWith('ai.voice.realtime.audio', {
      sessionId,
      pcm16: Uint8Array.of(0, 128, 0, 64)
    })
    emit({ type: 'user_transcript', text: 'Ask me', final: true })
    emit({ type: 'assistant_transcript', fullText: 'Partial reply', final: false })
    const audio = { type: 'audio', sampleRate: 24_000, samples: new Float32Array([0.5]) } as const
    emit({ ...audio, generation: 0 })
    emit({ type: 'barge_in', generation: 1, truncateItemId: 'reply' })
    emit({ ...audio, generation: 0 })
    emit({ ...audio, generation: 1 })
    expect(AudioGraph.sources).toHaveLength(2)
    expect(AudioGraph.sources[0].stop).toHaveBeenCalledOnce()
    expect(controller.getSnapshot().phase).toBe('interrupted')
    await vi.waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith(
        'ai.voice.realtime.interrupt',
        expect.objectContaining({ sessionId, audioEndMs: expect.any(Number), truncateItemId: 'reply' })
      )
    })
    await expect(controller.end()).resolves.toBeUndefined()
    expect(mocks.request).toHaveBeenCalledWith('ai.voice.realtime.end', { sessionId })
    expect(mocks.request).not.toHaveBeenCalledWith('ai.voice.realtime.turn', expect.anything())
    expect(mic.track.stop).toHaveBeenCalledOnce()
    expect(AudioGraph.sources[1].stop).toHaveBeenCalledOnce()
  })

  it('flushes a server interruption without echoing interrupt commands back through IPC', async () => {
    await controller.start({ modelId })
    let commands = 0
    mocks.request.mockImplementation(async (name) => {
      if (name === 'ai.voice.realtime.interrupt' && commands < 3) {
        commands++
        emit({ type: 'barge_in', generation: commands + 1 })
      }
    })
    emit({ type: 'audio', generation: 0, samples: new Float32Array(240), sampleRate: 24000 })
    emit({ type: 'barge_in', generation: 1 })
    expect(AudioGraph.sources[0].stop).toHaveBeenCalledOnce()
    expect(commands).toBe(0)
    await controller.interrupt()
    expect(commands).toBe(1)
  })

  it('keeps speaking until playback drains and counts samples without network gaps', async () => {
    await controller.start({ modelId })
    const audio = { type: 'audio', generation: 0, samples: new Float32Array(2400), sampleRate: 24000 } as const
    emit({ type: 'phase', phase: 'speaking' })
    emit(audio)
    AudioGraph.latest.currentTime = 1.6
    AudioGraph.sources[0].onended?.()
    emit(audio)
    emit({ type: 'turn_complete' })
    emit({ type: 'phase', phase: 'listening' })
    expect(controller.getSnapshot().phase).toBe('speaking')
    AudioGraph.latest.currentTime = 1.65
    await controller.interrupt()
    expect(mocks.request).toHaveBeenCalledWith('ai.voice.realtime.interrupt', { sessionId, audioEndMs: 150 })
    emit({ type: 'barge_in', generation: 1 })
    emit({ type: 'phase', phase: 'speaking' })
    emit({ ...audio, generation: 1 })
    emit({ type: 'turn_complete' })
    emit({ type: 'phase', phase: 'listening' })
    expect(controller.getSnapshot().phase).toBe('speaking')
    AudioGraph.sources[2].onended?.()
    expect(controller.getSnapshot().phase).toBe('listening')
  })

  it('reacquires the PCM input when the active track ends and releases only the replaced microphone', async () => {
    await controller.start({ modelId })
    controller.setMuted(true)
    const replacement = new Stream('audio')
    getUserMedia.mockResolvedValueOnce(replacement)
    mic.track.readyState = 'ended'
    mic.track.dispatchEvent(new Event('ended'))

    await vi.waitFor(() => expect(mocks.replaceInput).toHaveBeenCalledWith(replacement))
    expect(mic.track.stop).toHaveBeenCalledOnce()
    expect(replacement.track.enabled).toBe(false)
    expect(mocks.request.mock.calls.filter(([route]) => route === 'ai.voice.realtime.start')).toHaveLength(1)
    await controller.end()
    expect(replacement.track.stop).toHaveBeenCalledOnce()
  })

  it('releases a replacement microphone that arrives after the conversation is ended', async () => {
    await controller.start({ modelId })
    const capture = Promise.withResolvers<Stream>()
    getUserMedia.mockReturnValueOnce(capture.promise)
    mic.track.readyState = 'ended'
    mic.track.dispatchEvent(new Event('ended'))
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2))
    await controller.end()
    const replacement = new Stream('audio')
    capture.resolve(replacement)
    await vi.waitFor(() => expect(replacement.track.stop).toHaveBeenCalledOnce())
    expect(mocks.replaceInput).not.toHaveBeenCalled()
  })

  it('negotiates OpenAI WebRTC, tracks turns and interrupts over the data channel', async () => {
    const callsUrl = 'https://api.openai.com/v1/realtime/calls'
    mocks.request.mockImplementation(async (name, input) => {
      if (name === 'ai.voice.realtime.start') {
        sessionId = input.sessionId
        return { sessionId, transport: 'webrtc', callsUrl, clientSecret: 'ephemeral' }
      }
      return undefined
    })
    const fetch = vi.fn(async () => new Response('remote-answer'))
    vi.stubGlobal('fetch', fetch)
    await controller.start({ modelId })
    expect(Peer.latest.createDataChannel).toHaveBeenCalledWith('oai-events')
    expect(Peer.latest.addTrack).toHaveBeenCalledWith(mic.track, mic)
    expect(fetch).toHaveBeenCalledWith(
      callsUrl,
      expect.objectContaining({
        headers: { Authorization: 'Bearer ephemeral', 'Content-Type': 'application/sdp' },
        body: 'local-offer'
      })
    )
    expect(Peer.latest.setRemoteDescription).toHaveBeenCalledWith({ type: 'answer', sdp: 'remote-answer' })

    const channel = Peer.latest.channel
    channel.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u-q',
      transcript: 'A question'
    })
    channel.receive({
      type: 'response.audio_transcript.done',
      transcript: 'A spoken answer'
    })
    expect(controller.getSnapshot().turns).toEqual([
      expect.objectContaining({ role: 'user', text: 'A question' }),
      expect.objectContaining({ role: 'assistant', text: 'A spoken answer' })
    ])
    channel.receive({ type: 'output_audio_buffer.started', response_id: 'r-1' })
    await controller.interrupt()
    expect(channel.messages).toContainEqual({ type: 'output_audio_buffer.clear' })
  })

  it('falls back to WS and reconnects without requesting mic access again', async () => {
    mocks.request.mockImplementationOnce(async (_name, input) => {
      sessionId = input.sessionId
      return {
        sessionId,
        transport: 'webrtc',
        callsUrl: 'https://api.openai.com/v1/realtime/calls',
        clientSecret: 'ephemeral'
      }
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 403 }))
    )
    const phases: string[] = []
    const unsubscribe = controller.subscribe(() => phases.push(controller.getSnapshot().phase))
    await controller.start({ modelId, language: 'auto' })
    expect(phases).toContain('reconnecting')
    for (const [, input] of mocks.request.mock.calls) {
      expect(voiceRequestSchemas['ai.voice.realtime.start'].input.parse(input).language).toBeUndefined()
    }
    expect(Peer.latest.close).toHaveBeenCalledOnce()
    expect(controller.getSnapshot().transport).toBe('ws')
    controller.setMuted(true)
    emit({ type: 'error', reason: 'operation_failed', recoverable: true })
    expect(controller.getSnapshot().phase).toBe('reconnecting')
    await vi.waitFor(() =>
      expect(controller.getSnapshot()).toMatchObject({
        phase: 'listening',
        transport: 'ws',
        muted: true
      })
    )
    expect(getUserMedia).toHaveBeenCalledTimes(1)
    expect(mic.track.enabled).toBe(false)
    await mocks.write?.({ startFrame: 0, samples: new Float32Array([1]) })
    expect(mocks.request).not.toHaveBeenCalledWith(
      'ai.voice.realtime.audio',
      expect.objectContaining({ pcm16: expect.any(Uint8Array) })
    )
    await controller.end()
    expect(mocks.request).toHaveBeenCalledWith('ai.voice.realtime.end', { sessionId })
    unsubscribe()
  })

  it('discards a connecting session and releases the mic if the permission prompt resolves after end', async () => {
    const micPermission = Promise.withResolvers<Stream>()
    getUserMedia.mockReturnValueOnce(micPermission.promise)
    const starting = controller.start({ modelId })
    const cancelled = expect(starting).rejects.toMatchObject({ reason: 'aborted' })
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce())
    await controller.end()
    micPermission.resolve(mic)
    await cancelled
    expect(mic.track.stop).toHaveBeenCalledOnce()
    expect(controller.getSnapshot().phase).toBe('closed')
  })

  it('fails cleanly instead of entering listening when backend disconnects during mic permission prompt', async () => {
    const micPermission = Promise.withResolvers<Stream>()
    getUserMedia.mockReturnValueOnce(micPermission.promise)
    const starting = controller.start({ modelId })
    const failed = expect(starting).rejects.toMatchObject({ reason: 'operation_failed' })
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce())
    emit({ type: 'error', reason: 'operation_failed', recoverable: true })
    micPermission.resolve(mic)
    await failed
    expect(mic.track.stop).toHaveBeenCalledOnce()
    expect(controller.getSnapshot().phase).toBe('error')
  })

  it('bridges WebRTC tool calls and announces completed work updates for agent sessions', async () => {
    const callsUrl = 'https://api.openai.com/v1/realtime/calls'
    mocks.request.mockImplementation(async (name, input) => {
      if (name === 'ai.voice.realtime.start') {
        sessionId = input.sessionId
        return {
          sessionId,
          transport: 'webrtc',
          callsUrl,
          clientSecret: 'ephemeral'
        }
      }
      if (name === 'ai.voice.realtime.work') {
        if (input.action === 'submit') return { ok: true, status: 'started' }
        if (input.action === 'stop') return { ok: true, status: 'stopped' }
        return { ok: true, status: 'idle' }
      }
      if (name === 'ai.voice.realtime.end') {
        return { persistedMessageId: 'msg-end-1' }
      }
      return undefined
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('remote-answer'))
    )

    await controller.start({ modelId, topicId: 'agent-session:sess-1' })

    const channel = Peer.latest.channel
    channel.receive({ type: 'input_audio_buffer.committed', item_id: 'u1' })
    channel.receive({ type: 'response.output_audio_transcript.done', item_id: 'a1', transcript: 'Thursday' })
    channel.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u1',
      transcript: 'When?'
    })
    expect(controller.getSnapshot().turns.map((t) => t.text)).toEqual(['When?', 'Thursday'])
    channel.receive({
      type: 'response.done',
      response: {
        status: 'completed',
        output: [
          {
            type: 'function_call',
            status: 'completed',
            call_id: 'rtc-call-1',
            name: 'submit_work',
            arguments: JSON.stringify({ instruction: 'Fix the failing test', mode: 'follow-up' })
          }
        ]
      }
    })
    await vi.waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith('ai.voice.realtime.work', {
        sessionId,
        action: 'submit',
        instruction: 'Fix the failing test',
        mode: 'follow-up'
      })
      expect(channel.messages).toContainEqual({
        type: 'conversation.item.create',
        item: {
          type: 'function_call_output',
          call_id: 'rtc-call-1',
          output: JSON.stringify({ ok: true, status: 'started' })
        }
      })
    })

    channel.receive({ type: 'response.created', response: { id: 'rtc-followup' } })
    channel.receive({ type: 'output_audio_buffer.started', response_id: 'rtc-followup' })
    channel.receive({ type: 'response.done', response: { id: 'rtc-followup', status: 'completed', output: [] } })
    const beforeUpdate = channel.messages.length
    emit({ type: 'work_update', status: 'success', summary: 'Earlier result', announce: true })
    emit({ type: 'work_update', status: 'success', summary: 'All tests pass', announce: true })
    expect(channel.messages).toHaveLength(beforeUpdate)
    channel.receive({ type: 'input_audio_buffer.speech_started' })
    channel.receive({ type: 'output_audio_buffer.cleared', response_id: 'rtc-followup' })
    expect(controller.getSnapshot().turns[1].interrupted).toBeUndefined()
    channel.receive({ type: 'input_audio_buffer.speech_stopped' })
    channel.receive({ type: 'response.created', response: { id: 'user-reply' } })
    expect(channel.messages).toHaveLength(beforeUpdate)
    channel.receive({ type: 'response.done', response: { id: 'user-reply', status: 'completed' } })
    expect(channel.messages).toHaveLength(beforeUpdate + 2)
    expect(channel.messages).toContainEqual({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'system',
        content: [{ type: 'input_text', text: expect.stringContaining('All tests pass') }]
      }
    })

    await expect(controller.end()).resolves.toEqual({ persistedMessageId: 'msg-end-1' })
    expect(mocks.request).toHaveBeenCalledWith('ai.voice.realtime.end', { sessionId })
  })

  it('splits >20,000-char turns without truncation and incrementally flushes >200 unsynced turns before endRealtime', async () => {
    let attempts = 0
    mocks.request.mockImplementation(async (name, input) => {
      if (name === 'ai.voice.realtime.start') {
        sessionId = input.sessionId
        return {
          sessionId,
          transport: 'webrtc',
          callsUrl: 'https://api.openai.com/v1/realtime/calls',
          clientSecret: 'ephemeral'
        }
      }
      if (name === 'ai.voice.realtime.turn' && ++attempts <= 206) throw new Error('temporary sync failure')
      return undefined
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('remote-answer'))
    )
    await controller.start({ modelId, topicId: 'agent-session:sess-overflow' })
    const huge = 'a'.repeat(20_500)
    emit({ type: 'user_transcript', text: huge, final: true })
    for (let i = 1; i <= 204; i += 1) {
      emit({ type: 'user_transcript', text: `Turn ${i}`, final: true })
    }

    await controller.end()

    const overflowCalls = mocks.request.mock.calls.filter(([name]) => name === 'ai.voice.realtime.turn').slice(206)
    const endCall = mocks.request.mock.calls.find(([name]) => name === 'ai.voice.realtime.end')
    expect(overflowCalls).toHaveLength(6)
    const part0 = (overflowCalls[0][1] as { turn: { id: string; text: string; sequence?: number } }).turn
    const part1 = (overflowCalls[1][1] as { turn: { id: string; text: string; sequence?: number } }).turn
    expect(part0.text.length).toBe(20_000)
    expect(part1.text.length).toBe(500)
    expect(part1.id).toBe(`${part0.id}#1`)
    expect(part1.sequence).toBe(part0.sequence)
    expect(endCall).toBeDefined()
    expect((endCall![1] as { turns: unknown[] }).turns).toHaveLength(200)
  })

  it('skips AudioContext creation and redundant setSinkId on default WebRTC startup', async () => {
    const callsUrl = 'https://api.openai.com/v1/realtime/calls'
    mocks.request.mockImplementation(async (name, input) => {
      if (name === 'ai.voice.realtime.start') {
        sessionId = input.sessionId
        return { sessionId, transport: 'webrtc', callsUrl, clientSecret: 'ephemeral' }
      }
      return undefined
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('remote-answer'))
    )

    await controller.start({ modelId, outputDeviceId: null })
    expect(AudioGraph.count).toBe(0)
    expect(mocks.elementSetSinkId).not.toHaveBeenCalled()
  })

  it('falls back to default output when a saved outputDeviceId fails setSinkId at startup', async () => {
    const callsUrl = 'https://api.openai.com/v1/realtime/calls'
    mocks.request.mockImplementation(async (name, input) => {
      if (name === 'ai.voice.realtime.start') {
        sessionId = input.sessionId
        return { sessionId, transport: 'webrtc', callsUrl, clientSecret: 'ephemeral' }
      }
      return undefined
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('remote-answer'))
    )
    mocks.elementSetSinkId.mockRejectedValueOnce(new DOMException('Unavailable', 'NotFoundError'))

    await controller.start({ modelId, outputDeviceId: 'missing-speaker' })
    expect(mocks.elementSetSinkId).toHaveBeenCalledWith('missing-speaker')
    expect(controller.getSnapshot().phase).toBe('listening')
  })

  it('times out a hung getUserMedia call and stops late-resolving tracks', async () => {
    vi.useFakeTimers()
    const hungMic = Promise.withResolvers<Stream>()
    getUserMedia.mockReturnValueOnce(hungMic.promise)

    const starting = controller.start({ modelId })
    const timedOut = expect(starting).rejects.toMatchObject({ reason: 'timeout' })
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce())

    await vi.advanceTimersByTimeAsync(20_000)
    await timedOut
    expect(controller.getSnapshot().phase).toBe('error')

    hungMic.resolve(mic)
    await Promise.resolve()
    expect(mic.track.stop).toHaveBeenCalledOnce()
  })

  it('times out a hung WebSocket audio startup instead of staying in connecting forever', async () => {
    vi.useFakeTimers()
    const hungCapture = Promise.withResolvers<void>()
    mocks.startWithStream.mockReturnValueOnce(hungCapture.promise)

    const starting = controller.start({ modelId })
    const timedOut = expect(starting).rejects.toMatchObject({ reason: 'timeout' })
    await vi.waitFor(() => expect(mocks.startWithStream).toHaveBeenCalledOnce())

    await vi.advanceTimersByTimeAsync(12_000)
    await timedOut
    expect(controller.getSnapshot().phase).toBe('error')
  })

  it('primes audio output before mic capture, plays a ready chime once via CSP-safe blob WAV, and supports output muting', async () => {
    const events: string[] = []
    const playMock = vi.fn(async () => {
      events.push('audio.play')
    })
    const pauseMock = vi.fn()
    const createdAudios: Array<{
      src: string
      loop: boolean
      play: ReturnType<typeof vi.fn>
      pause: ReturnType<typeof vi.fn>
    }> = []
    class FakeAudio {
      src: string
      loop = false
      play = playMock
      pause = pauseMock
      constructor(src: string) {
        this.src = src
        createdAudios.push(this)
      }
    }
    vi.stubGlobal('Audio', FakeAudio)
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-voice-wav')
    getUserMedia.mockImplementationOnce(async () => {
      events.push('getUserMedia')
      return mic
    })

    try {
      await controller.start({ modelId })
      // Startup primer (looped silent WAV) wakes output before getUserMedia, then pauses once connected.
      const primers = createdAudios.filter((audio) => audio.loop)
      const chimes = createdAudios.filter((audio) => !audio.loop)
      expect(primers).toHaveLength(1)
      expect(pauseMock).toHaveBeenCalledOnce()
      expect(events.indexOf('audio.play')).toBeLessThan(events.indexOf('getUserMedia'))
      expect(chimes).toHaveLength(1)
      expect(chimes[0].src.startsWith('blob:')).toBe(true)

      controller.setOutputMuted(true)
      expect(controller.getSnapshot().outputMuted).toBe(true)
      expect(AudioGraph.latest.gain.gain.value).toBe(0)

      controller.setOutputMuted(false)
      expect(controller.getSnapshot().outputMuted).toBe(false)
      expect(AudioGraph.latest.gain.gain.value).toBe(1)

      // Reconnecting the same call with a live mic does not replay the initial ready chime.
      emit({ type: 'error', reason: 'operation_failed', recoverable: true })
      await vi.waitFor(() => expect(controller.getSnapshot().phase).toBe('listening'))
      expect(createdAudios.filter((audio) => !audio.loop)).toHaveLength(1)
    } finally {
      createObjectUrlSpy.mockRestore()
    }
  })

  it('mounts hidden WebRTC audio for AEC, tolerates transient ICE disconnect, and ignores benign protocol races', async () => {
    vi.useFakeTimers()
    const callsUrl = 'https://api.openai.com/v1/realtime/calls'
    mocks.request.mockImplementation(async (name, input) => {
      if (name === 'ai.voice.realtime.start') {
        sessionId = input.sessionId
        if (input.preferWebRtc === false) return { sessionId, transport: 'ws' }
        return { sessionId, transport: 'webrtc', callsUrl, clientSecret: 'ephemeral' }
      }
      return undefined
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('remote-answer'))
    )

    await controller.start({ modelId })
    const mountedAudio = document.body.querySelector('audio')
    expect(mountedAudio).not.toBeNull()
    expect(mountedAudio?.hidden).toBe(true)

    // Benign OpenAI race errors should not latch snapshot.error.
    Peer.latest.channel.receive({
      type: 'error',
      error: { message: 'Conversation already has an active response in progress' }
    })
    expect(controller.getSnapshot().error).toBeUndefined()

    // Non-benign protocol error surfaces, then clears once speech/phase resumes.
    Peer.latest.channel.receive({ type: 'error', error: { message: 'Unexpected server glitch' } })
    expect(controller.getSnapshot().error).toBe('operation_failed')
    Peer.latest.channel.receive({ type: 'output_audio_buffer.started', response_id: 'r-recover' })
    expect(controller.getSnapshot().error).toBeUndefined()

    // Transient ICE disconnect (<5s) recovers without closing WebRTC or falling back to WS.
    Peer.latest.connectionState = 'disconnected'
    Peer.latest.dispatchEvent(new Event('connectionstatechange'))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(Peer.latest.close).not.toHaveBeenCalled()
    expect(controller.getSnapshot().transport).toBe('webrtc')
    Peer.latest.connectionState = 'connected'
    Peer.latest.dispatchEvent(new Event('connectionstatechange'))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(Peer.latest.close).not.toHaveBeenCalled()

    // The first IPC failed. WebRTC turns must reach Main before the WS adapter takes ownership.
    mocks.request.mockRejectedValueOnce(new Error('temporary sync failure'))
    emit({ type: 'user_transcript', text: 'Before fallback', final: true })
    // Sustained ICE disconnect (>5s) triggers WS recovery.
    Peer.latest.connectionState = 'disconnected'
    Peer.latest.dispatchEvent(new Event('connectionstatechange'))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(Peer.latest.close).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(controller.getSnapshot().transport).toBe('ws'))

    const calls = mocks.request.mock.calls.map(([name]) => name)
    expect(calls.filter((name) => name === 'ai.voice.realtime.turn')).toHaveLength(2)
    expect(calls.lastIndexOf('ai.voice.realtime.turn')).toBeLessThan(calls.lastIndexOf('ai.voice.realtime.start'))
    await controller.end()
    expect(mocks.request).toHaveBeenLastCalledWith('ai.voice.realtime.end', { sessionId })
    expect(document.body.querySelector('audio')).toBeNull()
  })

  it('reacquires the microphone instead of dropping the call when the active track ends', async () => {
    const callsUrl = 'https://api.openai.com/v1/realtime/calls'
    mocks.request.mockImplementation(async (name, input) => {
      if (name === 'ai.voice.realtime.start') {
        sessionId = input.sessionId
        return { sessionId, transport: 'webrtc', callsUrl, clientSecret: 'ephemeral' }
      }
      return undefined
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('remote-answer'))
    )

    await controller.start({ modelId })
    const replacement = new Stream('audio')
    getUserMedia.mockResolvedValueOnce(replacement)
    mic.track.readyState = 'ended'
    mic.track.dispatchEvent(new Event('ended'))

    await vi.waitFor(() => expect(Peer.latest.replaceTrack).toHaveBeenCalledWith(replacement.track))
    expect(controller.getSnapshot().phase).toBe('listening')
    expect(controller.getSnapshot().error).toBeUndefined()
  })

  it('releases the default stream if it resolves while fallback devices are being enumerated', async () => {
    vi.useFakeTimers()
    const pending = Promise.withResolvers<Stream>()
    const devices = Promise.withResolvers<{ kind: string; deviceId: string; label: string }[]>()
    const enumerateDevices = vi.fn(() => devices.promise)
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia, enumerateDevices } })
    const abandoned = new Stream('audio')
    const builtin = new Stream('audio')
    getUserMedia.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(builtin)
    const starting = controller.start({ modelId })
    await vi.advanceTimersByTimeAsync(5000)
    expect(enumerateDevices).toHaveBeenCalledOnce()
    pending.resolve(abandoned)
    await Promise.resolve()
    devices.resolve([{ kind: 'audioinput', deviceId: 'builtin', label: 'Built-in' }])
    await starting
    expect(abandoned.track.stop).toHaveBeenCalledOnce()
    expect(builtin.track.stop).not.toHaveBeenCalled()
  })

  it('falls back to a built-in microphone when default Bluetooth getUserMedia hangs', async () => {
    vi.useFakeTimers()
    const hungDefault = Promise.withResolvers<Stream>()
    const builtIn = new Stream('audio')
    const enumerateDevices = vi.fn(async () => [
      { kind: 'audioinput', deviceId: 'default', groupId: 'bt-group', label: 'Default - Xiaomi Air 5' },
      { kind: 'audioinput', deviceId: 'bt-id', groupId: 'bt-group', label: 'Xiaomi Air 5' },
      { kind: 'audioinput', deviceId: 'iphone-id', groupId: 'iphone-group', label: 'iPhone Microphone' },
      { kind: 'audioinput', deviceId: 'builtin-id', groupId: 'mac-group', label: 'MacBook Pro Microphone' }
    ])
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia, enumerateDevices }
    })
    getUserMedia.mockReturnValueOnce(hungDefault.promise).mockResolvedValueOnce(builtIn)

    const starting = controller.start({ modelId })
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1))
    await vi.advanceTimersByTimeAsync(5_000)
    await starting

    expect(getUserMedia).toHaveBeenCalledTimes(2)
    expect(getUserMedia).toHaveBeenLastCalledWith(
      expect.objectContaining({
        audio: expect.objectContaining({ deviceId: { exact: 'builtin-id' } })
      })
    )
    expect(controller.getSnapshot().phase).toBe('listening')

    // Late-resolving hung default stream must be cleaned up immediately.
    const lateStream = new Stream('audio')
    hungDefault.resolve(lateStream)
    await Promise.resolve()
    expect(lateStream.track.stop).toHaveBeenCalledOnce()
  })

  it('aborts cleanly before start IPC or releases Main lease when end() races startRealtime()', async () => {
    const startDeferred = Promise.withResolvers<Record<string, unknown>>()
    mocks.request.mockImplementation((name, input) => {
      if (name === 'ai.voice.realtime.start') {
        sessionId = input.sessionId
        return startDeferred.promise
      }
      return Promise.resolve({})
    })

    const starting = controller.start({ modelId })
    await vi.waitFor(() =>
      expect(mocks.request.mock.calls.some(([name]) => name === 'ai.voice.realtime.start')).toBe(true)
    )
    await controller.end()

    startDeferred.resolve({ sessionId, transport: 'ws' })
    await expect(starting).rejects.toMatchObject({ reason: 'aborted' })
    expect(mocks.request).toHaveBeenCalledWith('ai.voice.realtime.end', { sessionId })
  })

  it('flushes WebRTC voice turns to Main before dispatching submit_work to pi-durable', async () => {
    getUserMedia.mockResolvedValueOnce(new Stream('audio'))
    const order: string[] = []
    mocks.request.mockImplementation(async (name, input) => {
      if (name === 'ai.voice.realtime.start') {
        sessionId = input.sessionId
        return {
          sessionId,
          transport: 'webrtc',
          callsUrl: 'https://api.openai.com/v1/realtime/calls',
          clientSecret: 'k'
        }
      }
      if (name === 'ai.voice.realtime.turn') {
        order.push(`turn:${input.turn.role}:${input.turn.text}`)
        return undefined
      }
      if (name === 'ai.voice.realtime.work') {
        order.push(`work:${input.action}:${input.instruction}`)
        return { ok: true, status: 'started' }
      }
      return undefined
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('remote-answer'))
    )

    await controller.start({ modelId })
    Peer.latest.channel.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u-1',
      transcript: 'Check the repo status'
    })
    Peer.latest.channel.receive({ type: 'response.created', response: { id: 'resp-1' } })
    Peer.latest.channel.receive({
      type: 'response.output_audio_transcript.delta',
      response_id: 'resp-1',
      item_id: 'item-1',
      delta: 'Sure, checking the repo now.'
    })
    Peer.latest.channel.receive({
      type: 'response.done',
      response: {
        id: 'resp-1',
        status: 'completed',
        output: [
          {
            type: 'function_call',
            status: 'completed',
            call_id: 'call-1',
            name: 'submit_work',
            arguments: JSON.stringify({ instruction: 'Run git status in workspace' })
          }
        ]
      }
    })

    await vi.waitFor(() =>
      expect(order).toEqual([
        'turn:user:Check the repo status',
        'turn:assistant:Sure, checking the repo now.',
        'work:submit:Run git status in workspace'
      ])
    )
  })

  it('normalizes RMS levels and reads AnalyserNode levels without exposing raw nodes', () => {
    expect(rmsToNormalizedLevel(0)).toBe(0)
    expect(rmsToNormalizedLevel(Number.NaN)).toBe(0)
    expect(rmsToNormalizedLevel(0.5)).toBeGreaterThan(0.5)

    const fakeAnalyser = {
      fftSize: 8,
      getByteTimeDomainData(target: Uint8Array) {
        target.fill(255)
      }
    } as unknown as AnalyserNode
    const readLevel = createAnalyserLevelReader(fakeAnalyser)
    expect(readLevel?.()).toBeGreaterThan(0.5)
    expect(createAnalyserLevelReader(undefined)).toBeUndefined()
  })

  it('completes WebRTC negotiation when iceConnectionState is connected even if connectionState lags', async () => {
    mocks.request.mockImplementation(async (name, input) => {
      if (name === 'ai.voice.realtime.start') {
        sessionId = input.sessionId
        return {
          sessionId,
          transport: 'webrtc',
          callsUrl: 'https://api.openai.com/v1/realtime/calls',
          clientSecret: 'ephemeral'
        }
      }
      return undefined
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('remote-answer'))
    )
    const customSetRemote = vi.fn(async function (this: Peer) {
      this.connectionState = 'connecting'
      this.iceConnectionState = 'connected'
      this.dispatchEvent(new Event('iceconnectionstatechange'))
      this.channel.readyState = 'open'
      this.channel.dispatchEvent(new Event('open'))
    })
    // Override per-instance via RTCPeerConnection wrapper for this test.
    const BasePeer = Peer
    class LaggingPeer extends BasePeer {
      override setRemoteDescription = customSetRemote
    }
    vi.stubGlobal('RTCPeerConnection', LaggingPeer)
    try {
      await controller.start({ modelId })
      expect(controller.getSnapshot()).toMatchObject({ phase: 'listening', transport: 'webrtc' })
    } finally {
      vi.stubGlobal('RTCPeerConnection', BasePeer)
    }
  })

  it('samples normalized WebRTC input and output audio levels via RTP getStats', async () => {
    mocks.request.mockImplementation(async (name, input) => {
      if (name === 'ai.voice.realtime.start') {
        sessionId = input.sessionId
        return {
          sessionId,
          transport: 'webrtc',
          callsUrl: 'https://api.openai.com/v1/realtime/calls',
          clientSecret: 'ephemeral'
        }
      }
      return undefined
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('remote-answer'))
    )
    const BasePeer = Peer
    class MeteredPeer extends BasePeer {
      override addTrack = vi.fn(() => ({
        replaceTrack: this.replaceTrack,
        getStats: vi.fn(
          async () =>
            new Map([['ms-1', { type: 'media-source', kind: 'audio', audioLevel: 0.25 }]]) as unknown as RTCStatsReport
        )
      }))
      override setRemoteDescription = vi.fn(async () => {
        this.dispatchEvent(
          Object.assign(new Event('track'), {
            track: new Track(),
            receiver: {
              getStats: vi.fn(
                async () =>
                  new Map([
                    ['in-1', { type: 'inbound-rtp', kind: 'audio', audioLevel: 0.5 }]
                  ]) as unknown as RTCStatsReport
              )
            }
          })
        )
        this.connectionState = 'connected'
        this.dispatchEvent(new Event('connectionstatechange'))
        this.channel.readyState = 'open'
        this.channel.dispatchEvent(new Event('open'))
      })
    }
    vi.stubGlobal('RTCPeerConnection', MeteredPeer)
    try {
      await controller.start({ modelId })
      await vi.waitFor(() => {
        expect(controller.getSnapshot().getInputLevel?.()).toBeGreaterThan(0.5)
        expect(controller.getSnapshot().getOutputLevel?.()).toBeGreaterThan(0.7)
      })
    } finally {
      vi.stubGlobal('RTCPeerConnection', BasePeer)
    }
  })

  it('tracks userSpeaking across speech_started, input_committed, thinking, and mute transitions', async () => {
    await controller.start({ modelId })
    expect(controller.getSnapshot().userSpeaking).toBeFalsy()

    emit({ type: 'speech_started' })
    expect(controller.getSnapshot().userSpeaking).toBe(true)

    emit({ type: 'input_committed', itemId: 'u-1' })
    expect(controller.getSnapshot().userSpeaking).toBe(false)

    emit({ type: 'speech_started' })
    expect(controller.getSnapshot().userSpeaking).toBe(true)

    emit({ type: 'phase', phase: 'thinking' })
    expect(controller.getSnapshot().userSpeaking).toBe(false)

    emit({ type: 'phase', phase: 'listening' })
    emit({ type: 'speech_started' })
    expect(controller.getSnapshot().userSpeaking).toBe(true)

    controller.setMuted(true)
    expect(controller.getSnapshot().userSpeaking).toBe(false)
  })

  it('never falls back to Continuity iPhone/iPad microphones when default getUserMedia hangs', async () => {
    vi.useFakeTimers()
    const hungDefault = Promise.withResolvers<Stream>()
    const enumerateDevices = vi.fn(async () => [
      { kind: 'audioinput', deviceId: 'default', groupId: 'mac-group', label: 'Default - MacBook Pro Microphone' },
      { kind: 'audioinput', deviceId: 'mac-id', groupId: 'mac-group', label: 'MacBook Pro Microphone' },
      { kind: 'audioinput', deviceId: 'iphone-id', groupId: 'iphone-group', label: '“User的iPhone”的麦克风' }
    ])
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia, enumerateDevices }
    })
    getUserMedia.mockReturnValueOnce(hungDefault.promise)

    const starting = controller.start({ modelId })
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1))
    await vi.advanceTimersByTimeAsync(5_000)
    // Must not attempt the iPhone Continuity virtual microphone.
    expect(getUserMedia).toHaveBeenCalledTimes(1)
    hungDefault.resolve(new Stream('audio'))
    await starting
    expect(controller.getSnapshot().phase).toBe('listening')
  })

  it('sends WebRTC assistant turns immediately with pendingSequence until earlier user transcript finishes', async () => {
    mocks.request.mockImplementation(async (name, input) => {
      if (name === 'ai.voice.realtime.start') {
        sessionId = input.sessionId
        return {
          sessionId,
          transport: 'webrtc',
          callsUrl: 'https://api.openai.com/v1/realtime/calls',
          clientSecret: 'ephemeral'
        }
      }
      return undefined
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('remote-answer'))
    )

    await controller.start({ modelId })
    const channel = Peer.latest.channel

    channel.receive({ type: 'input_audio_buffer.committed', item_id: 'item-u1' })
    channel.receive({ type: 'response.created', response: { id: 'resp-a1' } })
    channel.receive({
      type: 'response.audio_transcript.done',
      item_id: 'item-a1',
      transcript: '你好！'
    })
    channel.receive({ type: 'response.done', response: { id: 'resp-a1', status: 'completed' } })

    // UI shows the finalized assistant turn immediately and sends it to Main with pendingSequence.
    expect(controller.getSnapshot().turns.map((turn) => turn.id)).toEqual(['resp-a1'])
    await vi.waitFor(() => {
      const turnCalls = mocks.request.mock.calls.filter(([name]) => name === 'ai.voice.realtime.turn')
      expect(turnCalls).toHaveLength(1)
      expect(turnCalls[0][1]).toMatchObject({
        turn: { id: 'resp-a1', role: 'assistant', text: '你好！' },
        pendingSequence: 0
      })
    })

    channel.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item-u1',
      transcript: '你好'
    })

    await vi.waitFor(() => {
      const turnCalls = mocks.request.mock.calls.filter(([name]) => name === 'ai.voice.realtime.turn')
      expect(turnCalls).toHaveLength(2)
      expect(turnCalls[1][1]).toMatchObject({
        turn: { id: 'item-u1', role: 'user', text: '你好' }
      })
      expect(turnCalls[1][1]).not.toHaveProperty('pendingSequence')
    })
  })
})
