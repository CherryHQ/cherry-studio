import {
  deliveredFrames,
  getSystemDefaultMicrophone,
  getSystemDefaultOutput,
  isOwnSoundExcluded,
  microphoneErrorReason,
  openSystemSound,
  subscribeMicrophoneChanges,
  type MicrophoneDevice
} from '@renderer/services/voice'
import type { InterpretationCaptureEvent, InterpretationCaptureRequest } from '@shared/ai/interpretation'

const SAMPLE_RATE = 16_000
const DELIVERY_CHECK_MS = 1_000
/** An open microphone delivers many times a second, also in a silent room. */
const QUIET_LIMIT_MS = 3_000
/** The worklet answers within one block. Without an answer the main process makes an estimate. */
const STOP_ANSWER_MS = 500

interface PcmMessage {
  readonly type: 'pcm'
  readonly startFrame: number
  readonly capturedAt: number
  readonly samples: Float32Array<ArrayBuffer>
}

type WorkletMessage = PcmMessage | { readonly type: 'stopped'; readonly frames: number }

export interface CaptureWorkletNode {
  readonly port: Pick<MessagePort, 'onmessage' | 'postMessage' | 'close'>
  onprocessorerror: ((event: ErrorEvent) => void) | null
  connect(destination: AudioNode): void
  disconnect(): void
}

export interface CaptureAudioContext {
  readonly sampleRate: number
  readonly destination: AudioNode
  readonly audioWorklet: { addModule(url: string): Promise<void> }
  suspend(): Promise<void>
  resume(): Promise<void>
  close(): Promise<void>
  createMediaStreamSource(stream: MediaStream): Pick<MediaStreamAudioSourceNode, 'connect' | 'disconnect'>
}

export interface InterpretationCaptureDeps {
  readonly mediaDevices?: Pick<MediaDevices, 'getUserMedia' | 'getDisplayMedia'>
  readonly createAudioContext?: () => CaptureAudioContext
  readonly createWorkletNode?: (context: CaptureAudioContext) => CaptureWorkletNode
  readonly loadProcessorUrl?: () => Promise<string>
  /** Of the source: the default microphone, or what the system plays on. */
  readonly resolveDefaultDevice?: () => Promise<MicrophoneDevice | null>
  readonly subscribeDevices?: (onChange: () => void) => () => void
}

const sameDevice = (a: MicrophoneDevice | null, b: MicrophoneDevice | null) =>
  a?.deviceId === b?.deviceId && a?.label === b?.label

/**
 * Owns one opening of one source for the caption window: a microphone, or what the computer plays.
 * Disables browser gain, noise suppression, and echo cancellation so the main
 * process applies the measured automatic gain without touching system volume.
 */
export class InterpretationCapture {
  private readonly mediaDevices: Pick<MediaDevices, 'getUserMedia' | 'getDisplayMedia'>
  private readonly createAudioContext: () => CaptureAudioContext
  private readonly createWorkletNode: (context: CaptureAudioContext) => CaptureWorkletNode
  private readonly loadProcessorUrl: () => Promise<string>
  private readonly resolveDefaultDevice: () => Promise<MicrophoneDevice | null>
  private readonly subscribeDevices: (onChange: () => void) => () => void

  private context?: CaptureAudioContext
  private stream?: MediaStream
  private source?: Pick<MediaStreamAudioSourceNode, 'connect' | 'disconnect'>
  private node?: CaptureWorkletNode
  private unsubscribeDevices?: () => void
  private deliveryCheck?: ReturnType<typeof setInterval>
  private currentDefault: MicrophoneDevice | null = null
  private sending: Promise<void> = Promise.resolve()
  private closed = false
  private reportedTerminal = false
  private closing?: Promise<void>

  constructor(
    private readonly request: InterpretationCaptureRequest,
    private readonly write: (chunk: Omit<PcmMessage, 'type'>) => Promise<boolean>,
    private readonly onEvent: (event: InterpretationCaptureEvent) => void,
    deps: InterpretationCaptureDeps = {}
  ) {
    this.mediaDevices = deps.mediaDevices ?? navigator.mediaDevices
    this.createAudioContext = deps.createAudioContext ?? (() => new AudioContext({ sampleRate: SAMPLE_RATE }))
    this.createWorkletNode =
      deps.createWorkletNode ??
      ((context) =>
        new AudioWorkletNode(context as AudioContext, 'cherry-interpretation-capture', {
          channelCount: 1,
          channelCountMode: 'explicit',
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1]
        }))
    this.loadProcessorUrl =
      deps.loadProcessorUrl ?? (async () => (await import('./interpretationCaptureProcessor.ts?worker&url')).default)
    this.resolveDefaultDevice =
      deps.resolveDefaultDevice ??
      (request.source === 'microphone' ? getSystemDefaultMicrophone : getSystemDefaultOutput)
    this.subscribeDevices = deps.subscribeDevices ?? subscribeMicrophoneChanges
  }

  private get deviceId(): string | null {
    return this.request.deviceId
  }

  async start(): Promise<void> {
    if (this.closed) return
    try {
      const context = this.createAudioContext()
      this.context = context
      await context.suspend()
      if (this.closed) return

      const processorUrl = await this.loadProcessorUrl()
      if (this.closed) return
      await context.audioWorklet.addModule(processorUrl)
      if (this.closed) return
      if (context.sampleRate !== SAMPLE_RATE) {
        this.finishWith({ type: 'unavailable' })
        return
      }

      if (this.deviceId === null) {
        // Before opening, which can take seconds: a default that changes meanwhile has to be noticed.
        this.currentDefault = await this.resolveDefaultDevice()
        if (this.closed) return
        this.unsubscribeDevices = this.subscribeDevices(() => {
          void this.handleDeviceChange()
        })
      }

      const stream = await this.openStream()
      if (this.closed) {
        this.stopTracks(stream)
        return
      }
      this.stream = stream

      // Without permission for system sound there is no error, only a track that has ended.
      if (this.endedUnheard()) {
        this.finishWith({ type: 'denied' })
        return
      }
      for (const track of stream.getTracks()) {
        track.onended = () => {
          void this.handleTrackEnded()
        }
      }

      if (this.deviceId === null) {
        // Without permission the system names no default until the device has opened.
        if (this.currentDefault) await this.handleDeviceChange()
        else this.currentDefault = await this.resolveDefaultDevice()
        if (this.closed) return
      }

      const node = this.createWorkletNode(context)
      this.node = node
      node.onprocessorerror = () => this.finishWith({ type: 'unavailable' })
      node.port.onmessage = ({ data }: MessageEvent<WorkletMessage>) => {
        if (this.closed || data.type !== 'pcm') return
        // Silence from a device that has not delivered yet would pass for its return.
        if (this.request.source === 'microphone' && deliveredFrames(stream.getTracks()[0]) === 0) {
          node.port.postMessage({ type: 'ack', frames: data.samples.length })
          return
        }
        this.sending = this.sending.then(async () => {
          if (this.closed) return
          try {
            const keepGoing = await this.write({
              startFrame: data.startFrame,
              capturedAt: data.capturedAt,
              samples: data.samples
            })
            if (this.closed) return
            if (!keepGoing) {
              void this.close()
              return
            }
            this.node?.port.postMessage({ type: 'ack', frames: data.samples.length })
          } catch {
            this.finishWith({ type: 'unavailable' })
          }
        })
      }

      this.source = context.createMediaStreamSource(stream)
      this.source.connect(node as unknown as AudioNode)
      node.connect(context.destination)
      await context.resume()
      if (this.closed) return

      const device = stream.getTracks()[0]?.label ?? ''
      // The system's own entry `default` can be any device.
      const deviceId = this.deviceId ?? this.currentDefault?.deviceId
      this.onEvent({
        type: 'opened',
        device,
        ...(this.request.source === 'system'
          ? { ownSoundExcluded: isOwnSoundExcluded(stream) }
          : deviceId && deviceId !== 'default' && { deviceId })
      })
      // Not confirmed for system sound, which may deliver nothing while nothing plays.
      if (this.request.source === 'microphone') this.checkDelivery(stream.getTracks()[0])
    } catch (error) {
      if (this.closed) return
      const reason = microphoneErrorReason(error)
      this.finishWith({ type: reason === 'microphone_permission' ? 'denied' : 'unavailable' })
    }
  }

  /** Turns the source off at once. Then says how much was captured, unless another event already ended it. */
  close(): Promise<void> {
    if (this.closed) return this.closing ?? Promise.resolve()
    this.closed = true
    this.unsubscribeDevices?.()
    this.unsubscribeDevices = undefined
    clearInterval(this.deliveryCheck)
    const neverDelivered = deliveredFrames(this.stream?.getTracks()[0]) === 0
    if (this.stream) {
      this.stopTracks(this.stream)
      this.stream = undefined
    }
    this.source?.disconnect()
    this.source = undefined
    const { node, context } = this
    this.node = undefined
    this.context = undefined
    const stopped = node && this.stopWorklet(node)
    this.closing = (async () => {
      if (stopped && !this.reportedTerminal) {
        const frames = await stopped
        if (frames !== undefined) this.onEvent({ type: 'closed', frames: neverDelivered ? 0 : frames })
      }
      node?.disconnect()
      node?.port.close()
      await context?.close().catch(() => undefined)
    })()
    return this.closing
  }

  private stopWorklet({ port }: CaptureWorkletNode): Promise<number | undefined> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, STOP_ANSWER_MS)
      port.onmessage = ({ data }: MessageEvent<WorkletMessage>) => {
        if (data.type !== 'stopped') return
        clearTimeout(timer)
        resolve(data.frames)
      }
      port.postMessage({ type: 'stop' })
    })
  }

  private openStream(): Promise<MediaStream> {
    if (this.request.source === 'system') return openSystemSound(this.mediaDevices)
    const audio: MediaTrackConstraints = {
      ...(this.deviceId !== null && { deviceId: { exact: this.deviceId } }),
      autoGainControl: false,
      noiseSuppression: false,
      echoCancellation: false
    }
    return this.mediaDevices.getUserMedia({ audio, video: false })
  }

  private endedUnheard(): boolean {
    const track = this.stream?.getTracks()[0]
    return this.request.source === 'system' && track?.readyState === 'ended' && !deliveredFrames(track)
  }

  /** A device can stop delivering without ending its track. */
  private checkDelivery(track?: MediaStreamTrack): void {
    let frames = deliveredFrames(track)
    if (frames === undefined) return
    let deliveredAt = performance.now()
    this.deliveryCheck = setInterval(() => {
      const now = performance.now()
      const delivered = deliveredFrames(track)
      if (delivered !== frames) {
        frames = delivered
        deliveredAt = now
      } else if (now - deliveredAt >= QUIET_LIMIT_MS) {
        this.finishWith({ type: 'unavailable', quietSince: Math.round(Date.now() - (now - deliveredAt)) })
      }
    }, DELIVERY_CHECK_MS)
  }

  private async handleDeviceChange(): Promise<void> {
    if (this.closed || this.deviceId !== null) return
    const next = await this.resolveDefaultDevice().catch(() => null)
    if (this.closed || !next || sameDevice(next, this.currentDefault)) return
    this.finishWith({ type: 'default-changed' })
  }

  private async handleTrackEnded(): Promise<void> {
    if (this.closed) return
    if (this.endedUnheard()) {
      this.finishWith({ type: 'denied' })
      return
    }
    if (this.deviceId !== null) {
      this.finishWith({ type: 'unavailable' })
      return
    }
    const next = await this.resolveDefaultDevice().catch(() => null)
    if (this.closed) return
    if (next && !sameDevice(next, this.currentDefault)) {
      this.finishWith({ type: 'default-changed' })
    } else {
      this.finishWith({ type: 'unavailable' })
    }
  }

  private finishWith(
    event: Extract<InterpretationCaptureEvent, { type: 'denied' | 'unavailable' | 'default-changed' }>
  ): void {
    if (this.reportedTerminal) return
    this.reportedTerminal = true
    void this.close()
    this.onEvent(event)
  }

  private stopTracks(stream: MediaStream): void {
    for (const track of stream.getTracks()) {
      track.onended = null
      track.stop()
    }
  }
}
