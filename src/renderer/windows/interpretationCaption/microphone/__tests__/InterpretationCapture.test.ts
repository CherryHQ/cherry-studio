import { afterEach, describe, expect, it, vi } from 'vitest'

import type { MicrophoneDevice } from '@renderer/services/voice'
import type { InterpretationCaptureEvent } from '@shared/ai/interpretation'

import { type CaptureAudioContext, type CaptureWorkletNode, InterpretationCapture } from '../InterpretationCapture'

function createHarness(deviceId: string | null = null) {
  const tracks = [
    {
      label: 'Built-in Mic',
      onended: null as (() => void) | null,
      stop: vi.fn(),
      stats: undefined as { deliveredFrames: number } | undefined
    }
  ]
  const stream = { getTracks: () => tracks } as unknown as MediaStream
  const getUserMedia = vi.fn(async () => stream)
  const addModule = vi.fn(async () => undefined)
  const suspend = vi.fn(async () => undefined)
  const resume = vi.fn(async () => undefined)
  const closeContext = vi.fn(async () => undefined)
  const source = { connect: vi.fn(), disconnect: vi.fn() }
  const worklet = { answersStop: true }
  const port = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    /** The worklet had captured three chunks. `answersStop = false` stands for one that hangs. */
    postMessage: vi.fn((message: { type: string }) => {
      if (message.type !== 'stop' || !worklet.answersStop) return
      queueMicrotask(() => port.onmessage?.({ data: { type: 'stopped', frames: 4_800 } } as MessageEvent))
    }),
    close: vi.fn()
  }
  const node: CaptureWorkletNode = {
    port,
    onprocessorerror: null,
    connect: vi.fn(),
    disconnect: vi.fn()
  }
  const context: CaptureAudioContext = {
    sampleRate: 16_000,
    destination: {} as AudioNode,
    audioWorklet: { addModule },
    suspend,
    resume,
    close: closeContext,
    createMediaStreamSource: () => source
  }
  let currentDefault: MicrophoneDevice | null = { deviceId: 'builtin', label: 'Built-in Mic' }
  let onDeviceChange: (() => void) | undefined
  const unsubscribe = vi.fn(() => {
    onDeviceChange = undefined
  })
  const events: InterpretationCaptureEvent[] = []
  const write = vi.fn<ConstructorParameters<typeof InterpretationCapture>[2]>(async () => true)
  const capture = new InterpretationCapture('cap-1', deviceId, write, (event) => events.push(event), {
    mediaDevices: { getUserMedia },
    createAudioContext: () => context,
    createWorkletNode: () => node,
    loadProcessorUrl: async () => 'blob:processor',
    resolveDefaultMicrophone: async () => currentDefault,
    subscribeDevices: (listener) => {
      onDeviceChange = listener
      return unsubscribe
    }
  })
  return {
    capture,
    tracks,
    getUserMedia,
    node,
    port,
    worklet,
    closeContext,
    events,
    write,
    unsubscribe,
    setDefault: (next: MicrophoneDevice | null) => {
      currentDefault = next
    },
    fireDeviceChange: () => onDeviceChange?.()
  }
}

describe('InterpretationCapture', () => {
  afterEach(() => vi.useRealTimers())

  it('reports a microphone that stops delivering without ending, and since when', async () => {
    vi.useFakeTimers({ now: 1_000_000 })
    const h = createHarness('usb-1')
    const stats = { deliveredFrames: 0 }
    h.tracks[0].stats = stats
    await h.capture.start()
    for (let second = 1; second <= 10; second++) {
      stats.deliveredFrames += 48_000
      await vi.advanceTimersByTimeAsync(1_000)
    }
    expect(h.events).toEqual([{ type: 'opened', device: 'Built-in Mic', deviceId: 'usb-1' }])

    await vi.advanceTimersByTimeAsync(2_900)
    expect(h.events).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(100)
    expect(h.events.at(-1)).toEqual({ type: 'unavailable', quietSince: 1_010_000 })
    expect(h.tracks[0].stop).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(h.events).toHaveLength(2)
  })

  it('turns the microphone off at once when closed, and then says how much it had captured', async () => {
    const h = createHarness('usb-1')
    await h.capture.start()
    // The main process has not answered yet when the capture ends.
    const answer = Promise.withResolvers<boolean>()
    h.write.mockReturnValueOnce(answer.promise)
    const samples = new Float32Array(1_600)
    h.port.onmessage?.({ data: { type: 'pcm', startFrame: 0, capturedAt: 5_000, samples } } as MessageEvent)

    const closing = h.capture.close()
    expect(h.tracks[0].stop).toHaveBeenCalledOnce()
    expect(h.port.close).not.toHaveBeenCalled()
    await closing
    expect(h.events.slice(1)).toEqual([{ type: 'closed', frames: 4_800 }])
    expect(h.port.close).toHaveBeenCalledOnce()
    expect(h.closeContext).toHaveBeenCalledOnce()

    answer.resolve(false)
    await h.capture.close()
    expect(h.events).toHaveLength(2)
  })

  it('counts nothing as captured when the device had not delivered yet', async () => {
    const h = createHarness('usb-1')
    h.tracks[0].stats = { deliveredFrames: 0 }
    await h.capture.start()
    await h.capture.close()
    expect(h.events.at(-1)).toEqual({ type: 'closed', frames: 0 })
  })

  it('closes without a count when the audio engine does not answer', async () => {
    vi.useFakeTimers()
    const h = createHarness('usb-1')
    h.worklet.answersStop = false
    await h.capture.start()
    void h.capture.close()
    await vi.advanceTimersByTimeAsync(500)
    expect(h.closeContext).toHaveBeenCalledOnce()
    expect(h.events).toHaveLength(1)
  })

  it('sends nothing before the device has delivered, because silence would pass for its return', async () => {
    const h = createHarness('usb-1')
    const stats = { deliveredFrames: 0 }
    h.tracks[0].stats = stats
    await h.capture.start()
    const samples = new Float32Array(1_600)
    h.port.onmessage?.({ data: { type: 'pcm', startFrame: 0, capturedAt: 5_000, samples } } as MessageEvent)
    expect(h.port.postMessage).toHaveBeenCalledWith({ type: 'ack', frames: 1_600 })
    expect(h.write).not.toHaveBeenCalled()

    stats.deliveredFrames = 4_800
    h.port.onmessage?.({ data: { type: 'pcm', startFrame: 1_600, capturedAt: 5_100, samples } } as MessageEvent)
    await vi.waitFor(() => expect(h.write).toHaveBeenCalledWith({ startFrame: 1_600, capturedAt: 5_100, samples }))
    await h.capture.close()
  })

  it('requests raw mono audio without browser processing, reports opened, acks chunks, and closes when write returns false', async () => {
    const h = createHarness('usb-1')
    await h.capture.start()

    expect(h.getUserMedia).toHaveBeenCalledWith({
      audio: {
        deviceId: { exact: 'usb-1' },
        autoGainControl: false,
        noiseSuppression: false,
        echoCancellation: false
      },
      video: false
    })
    expect(h.events).toEqual([{ type: 'opened', device: 'Built-in Mic', deviceId: 'usb-1' }])

    const samples = new Float32Array(1_600)
    h.port.onmessage?.({ data: { type: 'pcm', startFrame: 0, capturedAt: 5_000, samples } } as MessageEvent)
    await vi.waitFor(() => expect(h.port.postMessage).toHaveBeenCalledWith({ type: 'ack', frames: 1_600 }))
    expect(h.write).toHaveBeenCalledWith({ startFrame: 0, capturedAt: 5_000, samples })

    h.write.mockResolvedValueOnce(false)
    h.port.onmessage?.({ data: { type: 'pcm', startFrame: 1_600, capturedAt: 5_100, samples } } as MessageEvent)
    await vi.waitFor(() => expect(h.tracks[0].stop).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(h.closeContext).toHaveBeenCalledOnce())
    expect(h.port.close).toHaveBeenCalledOnce()
    expect(h.events.slice(1)).toEqual([{ type: 'closed', frames: 4_800 }])
  })

  it('omits deviceId when following the system default and reports default-changed only when default changes', async () => {
    const h = createHarness(null)
    await h.capture.start()
    expect(h.getUserMedia).toHaveBeenCalledWith({
      audio: {
        autoGainControl: false,
        noiseSuppression: false,
        echoCancellation: false
      },
      video: false
    })

    // Unrelated device change keeps capture open.
    h.fireDeviceChange()
    await Promise.resolve()
    expect(h.events).toEqual([{ type: 'opened', device: 'Built-in Mic', deviceId: 'builtin' }])

    h.setDefault({ deviceId: 'headset', label: 'Headset' })
    h.fireDeviceChange()
    await vi.waitFor(() =>
      expect(h.events).toEqual([
        { type: 'opened', device: 'Built-in Mic', deviceId: 'builtin' },
        { type: 'default-changed' }
      ])
    )
    expect(h.tracks[0].stop).toHaveBeenCalledOnce()
    expect(h.unsubscribe).toHaveBeenCalledOnce()
  })

  it('maps permission errors to denied and device or processor errors to unavailable', async () => {
    const denied = createHarness('usb-1')
    denied.getUserMedia.mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'))
    await denied.capture.start()
    expect(denied.events).toEqual([{ type: 'denied' }])

    const missing = createHarness('usb-1')
    missing.getUserMedia.mockRejectedValueOnce(
      Object.assign(new DOMException('missing', 'OverconstrainedError'), { constraint: 'deviceId' })
    )
    await missing.capture.start()
    expect(missing.events).toEqual([{ type: 'unavailable' }])

    const broken = createHarness('usb-1')
    await broken.capture.start()
    broken.node.onprocessorerror?.(new ErrorEvent('processorerror'))
    expect(broken.events.at(-1)).toEqual({ type: 'unavailable' })
    expect(broken.tracks[0].stop).toHaveBeenCalledOnce()
  })

  it('distinguishes track end on explicit device from a changed system default', async () => {
    const explicit = createHarness('usb-1')
    await explicit.capture.start()
    explicit.tracks[0].onended?.()
    await vi.waitFor(() => expect(explicit.events.at(-1)).toEqual({ type: 'unavailable' }))

    const following = createHarness(null)
    await following.capture.start()
    following.setDefault({ deviceId: 'headset', label: 'Headset' })
    following.tracks[0].onended?.()
    await vi.waitFor(() => expect(following.events.at(-1)).toEqual({ type: 'default-changed' }))
  })

  it('stops tracks opened after close was called mid-start', async () => {
    const h = createHarness('usb-1')
    const pending = Promise.withResolvers<MediaStream>()
    h.getUserMedia.mockReturnValueOnce(pending.promise)
    const started = h.capture.start()
    await vi.waitFor(() => expect(h.getUserMedia).toHaveBeenCalledOnce())
    await h.capture.close()
    pending.resolve({ getTracks: () => h.tracks } as unknown as MediaStream)
    await started

    expect(h.tracks[0].stop).toHaveBeenCalledOnce()
    expect(h.events).toEqual([])
  })

  it('notices a system default that changed while the device was opening', async () => {
    const h = createHarness(null)
    const pending = Promise.withResolvers<MediaStream>()
    h.getUserMedia.mockReturnValueOnce(pending.promise)
    const started = h.capture.start()
    await vi.waitFor(() => expect(h.getUserMedia).toHaveBeenCalledOnce())
    h.setDefault({ deviceId: 'headset', label: 'Headset' })
    pending.resolve({ getTracks: () => h.tracks } as unknown as MediaStream)
    await started

    expect(h.events).toEqual([{ type: 'default-changed' }])
    expect(h.tracks[0].stop).toHaveBeenCalledOnce()
  })
})
