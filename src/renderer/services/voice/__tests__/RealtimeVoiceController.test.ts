import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SpeechPcmChunk, VoiceRealtimeEvent } from '@shared/ai/voice'
import { createUniqueModelId } from '@shared/data/types/model'

import { RealtimeVoiceController } from '../RealtimeVoiceController'

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  replaceInput: vi.fn(),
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
    async startWithStream() {}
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
  constructor() {
    AudioGraph.latest = this
  }
  static sources: Array<{ stop: ReturnType<typeof vi.fn>; onended?: () => void }> = []
  destination = {}
  currentTime = 1
  resume = vi.fn(async () => undefined)
  close = vi.fn(async () => undefined)
  setSinkId = vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined)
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
  channel = new Channel()
  replaceTrack = vi.fn(async () => undefined)
  addTrack = vi.fn(() => ({ replaceTrack: this.replaceTrack }))
  createDataChannel = vi.fn(() => this.channel)
  close = vi.fn()
  createOffer = async () => ({ type: 'offer', sdp: 'local-offer' })
  setLocalDescription = vi.fn(async () => undefined)
  setRemoteDescription = vi.fn(async () => {
    this.connectionState = 'connected'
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
const mic = new Stream('audio')
let sessionId: string
let handleEvent: (payload: { sessionId: string; event: VoiceRealtimeEvent }) => void
let controller: RealtimeVoiceController

function emit(event: VoiceRealtimeEvent) {
  handleEvent({ sessionId, event })
}

beforeEach(() => {
  vi.stubGlobal('AudioContext', AudioGraph)
  vi.stubGlobal('RTCPeerConnection', Peer)
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined)
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } })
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
  it('uses PCM IPC for the mic, flushes interrupted output and ends with transcript text', async () => {
    await controller.start({ modelId })
    const state = controller.getSnapshot()
    expect(state).toMatchObject({ phase: 'listening', transport: 'ws' })
    await mocks.write?.({ startFrame: 0, samples: new Float32Array([-1, 0.5]) })
    expect(mocks.request).toHaveBeenCalledWith('ai.voice.realtime.audio', {
      sessionId,
      pcm16: Uint8Array.of(0, 128, 0, 64)
    })
    await controller.sendText('  Ask me  ')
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
    expect(mocks.request).toHaveBeenCalledWith('ai.voice.realtime.end', {
      sessionId,
      turns: [
        expect.objectContaining({ role: 'user', text: 'Ask me' }),
        expect.objectContaining({ role: 'assistant', text: 'Partial reply', interrupted: true })
      ]
    })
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

  it('changes the PCM input without reopening the call and releases only the replaced microphone', async () => {
    await controller.start({ modelId })
    controller.setMuted(true)
    const replacement = new Stream('audio')
    getUserMedia.mockResolvedValueOnce(replacement)
    await controller.setMicrophoneDevice('headset')

    expect(getUserMedia).toHaveBeenLastCalledWith(
      expect.objectContaining({
        audio: expect.objectContaining({ deviceId: { exact: 'headset' }, echoCancellation: true })
      })
    )
    expect(mocks.replaceInput).toHaveBeenCalledWith(replacement)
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
    const switching = controller.setMicrophoneDevice('headset')
    await controller.end()
    const replacement = new Stream('audio')
    capture.resolve(replacement)
    await expect(switching).rejects.toMatchObject({ reason: 'aborted' })
    expect(replacement.track.stop).toHaveBeenCalledOnce()
    expect(mocks.replaceInput).not.toHaveBeenCalled()
  })

  it('negotiates OpenAI WebRTC, tracks turns and sends text over the data channel', async () => {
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
    const replacement = new Stream('audio')
    getUserMedia.mockResolvedValueOnce(replacement)
    await controller.setMicrophoneDevice('headset')
    expect(Peer.latest.replaceTrack).toHaveBeenCalledWith(replacement.track)
    expect(mic.track.stop).toHaveBeenCalledOnce()

    await controller.sendText('A question')
    const channel = Peer.latest.channel
    channel.receive({
      type: 'response.audio_transcript.done',
      transcript: 'A spoken answer'
    })
    expect(controller.getSnapshot().turns).toEqual([
      expect.objectContaining({ role: 'user', text: 'A question' }),
      expect.objectContaining({ role: 'assistant', text: 'A spoken answer' })
    ])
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
    await controller.start({ modelId })
    expect(phases).toContain('reconnecting')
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
    expect(mocks.request).not.toHaveBeenCalledWith('ai.voice.realtime.audio', expect.anything())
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

  it('bridges WebRTC tool calls, work updates, hand-off, and stop for agent sessions', async () => {
    const callsUrl = 'https://api.openai.com/v1/realtime/calls'
    mocks.request.mockImplementation(async (name, input) => {
      if (name === 'ai.voice.realtime.start') {
        sessionId = input.sessionId
        return {
          sessionId,
          transport: 'webrtc',
          supportsWork: true,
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
        return { persistedMessageId: 'msg-end-1', syncedToNative: true }
      }
      return undefined
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('remote-answer'))
    )

    await controller.start({ modelId, topicId: 'agent-session:sess-1' })
    expect(controller.getSnapshot().supportsWork).toBe(true)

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

    channel.receive({ type: 'response.done', response: { status: 'completed', output: [] } })
    emit({ type: 'work_update', status: 'success', summary: 'All tests pass', announce: true })
    expect(controller.getSnapshot().workState).toEqual({ status: 'success', summary: 'All tests pass' })
    expect(channel.messages).toContainEqual({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '[Background agent update: success] All tests pass' }]
      }
    })

    await controller.sendText('Also check lint')
    await vi.waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith('ai.voice.realtime.turn', {
        sessionId,
        turn: expect.objectContaining({ role: 'user', text: 'Also check lint' })
      })
    })
    await expect(controller.handOffToAgent()).resolves.toBe(true)
    expect(mocks.request).toHaveBeenCalledWith(
      'ai.voice.realtime.work',
      expect.objectContaining({
        sessionId,
        action: 'submit',
        mode: 'follow-up',
        instruction: expect.stringContaining('User: Also check lint')
      })
    )

    await controller.stopWork()
    expect(mocks.request).toHaveBeenCalledWith('ai.voice.realtime.work', {
      sessionId,
      action: 'stop'
    })

    await expect(controller.end()).resolves.toEqual({ persistedMessageId: 'msg-end-1', syncedToNative: true })
    expect(mocks.request).toHaveBeenCalledWith('ai.voice.realtime.end', { sessionId })
  })

  it('clamps >20,000-char turns and incrementally flushes >200 unsynced turns before endRealtime', async () => {
    await controller.start({ modelId, topicId: 'agent-session:sess-overflow' })
    const huge = 'a'.repeat(20_500)
    emit({ type: 'user_transcript', text: huge, final: true })
    for (let i = 1; i <= 204; i += 1) {
      emit({ type: 'user_transcript', text: `Turn ${i}`, final: true })
    }

    await controller.end()

    const overflowCalls = mocks.request.mock.calls.filter(([name]) => name === 'ai.voice.realtime.turn')
    const endCall = mocks.request.mock.calls.find(([name]) => name === 'ai.voice.realtime.end')
    expect(overflowCalls).toHaveLength(5)
    expect((overflowCalls[0][1] as { turn: { text: string } }).turn.text.length).toBe(20_000)
    expect((overflowCalls[0][1] as { turn: { text: string } }).turn.text.endsWith('…')).toBe(true)
    expect(endCall).toBeDefined()
    expect((endCall![1] as { turns: unknown[] }).turns).toHaveLength(200)
  })
})
