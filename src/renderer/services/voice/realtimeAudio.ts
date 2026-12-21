type SinkAudioContext = AudioContext & { setSinkId?: (id: string) => Promise<void> }
type SinkAudioElement = HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }

let cachedReadyChimeUrl: string | undefined
let cachedSilentPrimerUrl: string | undefined

function encodeMonoPcm16Wav(sampleRate: number, totalSamples: number, writeSample?: (index: number) => number): string {
  const dataBytes = totalSamples * 2
  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i))
  }
  writeAscii(0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeAscii(36, 'data')
  view.setUint32(40, dataBytes, true)

  if (writeSample) {
    for (let i = 0; i < totalSamples; i += 1) {
      const sample = writeSample(i)
      view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, sample)) * 32767), true)
    }
  }

  if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }))
  }
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return `data:audio/wav;base64,${btoa(binary)}`
}

function buildReadyChimeWavUrl(): string {
  if (cachedReadyChimeUrl) return cachedReadyChimeUrl
  const sampleRate = 24_000
  const totalSamples = Math.round(sampleRate * 0.15)
  // Soft 150ms two-note chime (E5 -> A5) with smooth attack and decay.
  let phase = 0
  cachedReadyChimeUrl = encodeMonoPcm16Wav(sampleRate, totalSamples, (i) => {
    const t = i / sampleRate
    const freq = t < 0.055 ? 659.25 : 880
    phase += (2 * Math.PI * freq) / sampleRate
    const attack = Math.min(1, t / 0.012)
    const release = Math.min(1, (totalSamples - i) / (sampleRate * 0.05))
    const decay = Math.exp(-t * 14)
    return Math.sin(phase) * 0.18 * attack * release * decay
  })
  return cachedReadyChimeUrl
}

/**
 * Wake the host audio output device with an inaudible looped WAV before starting microphone capture.
 * On macOS with an idle system audio tap (e.g. CoreAudio HALS_MultiTap), starting input before output
 * can stall CoreAudio StartIOThread (error 0x3C) and block Chromium's AudioService; starting output
 * first lets input open immediately.
 */
export async function primeAudioOutput(outputDeviceId?: string | null): Promise<() => void> {
  if (typeof Audio === 'undefined') return () => undefined
  cachedSilentPrimerUrl ??= encodeMonoPcm16Wav(24_000, 24_000)
  const audio = new Audio(cachedSilentPrimerUrl) as SinkAudioElement
  audio.loop = true
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    audio.pause?.()
    audio.src = ''
  }
  try {
    if (outputDeviceId && typeof audio.setSinkId === 'function') {
      await audio.setSinkId(outputDeviceId).catch(() => undefined)
    }
    if (disposed) return dispose
    await audio.play()
  } catch {
    dispose()
    return () => undefined
  }
  return dispose
}

/** Play a subtle ready chime through HTMLAudioElement (never constructs AudioContext). */
export function playReadyChime(outputDeviceId?: string | null): void {
  if (typeof Audio === 'undefined') return
  const audio = new Audio(buildReadyChimeWavUrl()) as SinkAudioElement
  const startPlayback = () => {
    void audio.play().catch(() => undefined)
  }
  if (outputDeviceId && typeof audio.setSinkId === 'function') {
    void audio
      .setSinkId(outputDeviceId)
      .catch(() => undefined)
      .finally(startPlayback)
    return
  }
  startPlayback()
}

export const stopMediaStream = (stream?: MediaStream | null): void => {
  stream?.getTracks().forEach((track) => track.stop())
}

/** Map linear RMS audio amplitude (0..1) from -50..-6 dB into a normalized 0..1 visual level. */
export function rmsToNormalizedLevel(rms: number): number {
  if (!Number.isFinite(rms) || rms <= 0) return 0
  return Math.max(0, Math.min(1, (20 * Math.log10(rms) + 50) / 44))
}

export function createAnalyserLevelReader(analyser?: AnalyserNode): (() => number) | undefined {
  if (!analyser || typeof analyser.getByteTimeDomainData !== 'function') return undefined
  const buffer = new Uint8Array(analyser.fftSize || 1024)
  return () => {
    analyser.getByteTimeDomainData(buffer)
    let sumSquares = 0
    for (const sample of buffer) sumSquares += ((sample - 128) / 128) ** 2
    return rmsToNormalizedLevel(Math.sqrt(sumSquares / buffer.length))
  }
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
  private readonly context?: SinkAudioContext
  private readonly gain?: GainNode
  readonly analyser?: AnalyserNode
  private readonly queue = new Map<AudioBufferSourceNode, { start: number; duration: number }>()
  private cursor = 0
  private played = 0
  private turnStart = 0
  onDrained?: () => void
  private nextTurn = true
  private muted = false
  private mountedElement = false

  constructor(private readonly element?: HTMLAudioElement) {
    if (element) {
      element.autoplay = true
      if (!element.isConnected && typeof document !== 'undefined' && document.body?.appendChild) {
        element.hidden = true
        element.setAttribute('aria-hidden', 'true')
        document.body.appendChild(element)
        this.mountedElement = true
      }
      return
    }
    const context: SinkAudioContext = new AudioContext()
    const analyser = context.createAnalyser()
    if (typeof context.createGain === 'function') {
      const gain = context.createGain()
      analyser.connect(gain)
      gain.connect(context.destination)
      this.gain = gain
    } else {
      analyser.connect(context.destination)
    }
    this.context = context
    this.analyser = analyser
  }

  setMuted(muted: boolean): void {
    this.muted = muted
    if (this.element) this.element.muted = muted
    if (this.gain) this.gain.gain.value = muted ? 0 : 1
  }

  async start(deviceId: string | null): Promise<void> {
    if (deviceId) {
      try {
        if (this.element) await this.element.setSinkId?.(deviceId)
        else await this.context?.setSinkId?.(deviceId)
      } catch {
        // Fall back to system default output if a previously selected speaker is unavailable.
      }
    }
    await this.context?.resume()
  }

  attachRemoteTrack(track: MediaStreamTrack): void {
    if (!this.element) return
    this.element.muted = this.muted
    this.element.srcObject = new MediaStream([track])
    void this.element.play().catch(() => undefined)
  }

  enqueue(samples: Float32Array, sampleRate: number): void {
    if (!samples.length || !this.context || !this.analyser) return
    const buffer = this.context.createBuffer(1, samples.length, sampleRate)
    buffer.getChannelData(0).set(samples)
    const source = this.context.createBufferSource()
    source.buffer = buffer
    source.connect(this.analyser)
    source.onended = () => {
      if (!this.queue.delete(source)) return
      source.disconnect()
      if (start >= this.turnStart) this.played += buffer.duration
      if (!this.queue.size) this.onDrained?.()
    }
    const start = Math.max(this.cursor, this.context.currentTime)
    if (this.nextTurn) {
      this.played = 0
      this.turnStart = start
      this.nextTurn = false
    }
    this.cursor = start + buffer.duration
    this.queue.set(source, { start, duration: buffer.duration })
    source.start(start)
  }

  completeTurn(): void {
    this.nextTurn = true
  }

  get playing(): boolean {
    return this.queue.size > 0
  }

  playedMs(): number {
    if (!this.context) return 0
    let seconds = this.played
    const now = this.context.currentTime
    for (const { start, duration } of this.queue.values()) {
      if (start >= this.turnStart) seconds += Math.min(duration, Math.max(0, now - start))
    }
    return Math.round(seconds * 1000)
  }

  flush(): void {
    for (const source of this.queue.keys()) {
      source.stop()
      source.disconnect()
    }
    this.queue.clear()
    this.onDrained = undefined
    this.played = 0
    this.cursor = this.context?.currentTime ?? 0
    this.nextTurn = true
  }

  close(): void {
    this.flush()
    this.gain?.disconnect()
    this.analyser?.disconnect()
    if (this.element) {
      this.element.pause()
      this.element.srcObject = null
      if (this.mountedElement) {
        this.mountedElement = false
        this.element.remove()
      }
    }
    void this.context?.close().catch(() => undefined)
  }
}
