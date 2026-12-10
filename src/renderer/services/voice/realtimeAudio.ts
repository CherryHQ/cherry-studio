type SinkAudioContext = AudioContext & { setSinkId?: (id: string) => Promise<void> }

export const stopMediaStream = (stream?: MediaStream | null): void => {
  stream?.getTracks().forEach((track) => track.stop())
}

export function encodePcm16(samples: Float32Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(samples.length * 2)
  const view = new DataView(bytes.buffer)
  for (const [index, value] of samples.entries()) {
    const sample = Math.max(-1, Math.min(1, value))
    view.setInt16(index * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true)
  }
  return bytes
}

export class RealtimeAudioOutput {
  private readonly context: SinkAudioContext = new AudioContext()
  readonly analyser = this.context.createAnalyser()
  private readonly queue = new Set<AudioBufferSourceNode>()
  private cursor = 0
  private turnStart = 0
  private turnEnd = 0
  private nextTurn = true
  private remote?: MediaStreamAudioSourceNode
  private microphone?: MediaStreamAudioSourceNode
  private microphoneAnalyser?: AnalyserNode

  constructor(private readonly element?: HTMLAudioElement) {
    if (!element) this.analyser.connect(this.context.destination)
  }

  async start(deviceId: string | null): Promise<void> {
    await this.setSink(deviceId)
    await this.context.resume()
  }

  async setSink(deviceId: string | null): Promise<void> {
    if (this.element) await this.element.setSinkId?.(deviceId ?? '')
    else await this.context.setSinkId?.(deviceId ?? '')
  }

  analyseInput(stream: MediaStream): AnalyserNode {
    const analyser = (this.microphoneAnalyser ??= this.context.createAnalyser())
    this.microphone?.disconnect()
    this.microphone = this.context.createMediaStreamSource(stream)
    this.microphone.connect(analyser)
    return analyser
  }

  attachRemoteTrack(track: MediaStreamTrack): void {
    if (!this.element) return
    const stream = new MediaStream([track])
    this.remote?.disconnect()
    this.remote = this.context.createMediaStreamSource(stream)
    this.remote.connect(this.analyser)
    this.element.srcObject = stream
    void this.element.play().catch(() => undefined)
  }

  enqueue(samples: Float32Array, sampleRate: number): void {
    if (!samples.length) return
    const buffer = this.context.createBuffer(1, samples.length, sampleRate)
    buffer.getChannelData(0).set(samples)
    const source = this.context.createBufferSource()
    source.buffer = buffer
    source.connect(this.analyser)
    source.onended = () => {
      this.queue.delete(source)
      source.disconnect()
    }
    const start = Math.max(this.cursor, this.context.currentTime)
    if (this.nextTurn) {
      this.turnStart = start
      this.nextTurn = false
    }
    this.cursor = start + buffer.duration
    this.turnEnd = this.cursor
    this.queue.add(source)
    source.start(start)
  }

  completeTurn(): void {
    this.nextTurn = true
  }

  playedMs(): number {
    return Math.round(Math.max(0, Math.min(this.context.currentTime, this.turnEnd) - this.turnStart) * 1000)
  }

  flush(): void {
    for (const source of this.queue) {
      source.stop()
      source.disconnect()
    }
    this.queue.clear()
    this.cursor = this.turnEnd = this.turnStart = this.context.currentTime
    this.nextTurn = true
  }

  close(): void {
    this.flush()
    this.remote?.disconnect()
    this.microphone?.disconnect()
    this.analyser.disconnect()
    if (this.element) {
      this.element.pause()
      this.element.srcObject = null
    }
    void this.context.close().catch(() => undefined)
  }
}
