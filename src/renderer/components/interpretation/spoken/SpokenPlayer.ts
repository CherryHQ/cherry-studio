import { UNKNOWN_DEFAULT_OUTPUT } from '@renderer/services/voice'

/** A change of the volume without a click. */
const VOLUME_FADE_S = 0.02

/** TypeScript does not know `setSinkId` of an audio context yet. */
type SinkAudioContext = AudioContext & { setSinkId(sinkId: string): Promise<void> }

interface Playback {
  readonly context: SinkAudioContext
  readonly volume: GainNode
  readonly stopped: PromiseWithResolvers<false>
}

/**
 * Plays one sound at a time inside the application, so that a capture of the system sound can leave it out.
 * Each sound opens the device anew and lets go of it at the end.
 */
export class SpokenPlayer {
  private playback?: Playback
  private volume = 1

  /** From 0 to 1. Applies to the current sound at once. */
  setVolume(volume: number): void {
    this.volume = volume
    const { playback } = this
    playback?.volume.gain.setTargetAtTime(volume, playback.context.currentTime, VOLUME_FADE_S)
  }

  /**
   * Replaces the sound before it. Resolves with true when the sound was heard to its end and with false when it was
   * stopped. Rejects if the device or the file cannot be played.
   */
  async play(audio: Uint8Array, outputId: string): Promise<boolean> {
    this.stop()
    const context = new AudioContext() as SinkAudioContext
    const playback: Playback = { context, volume: context.createGain(), stopped: Promise.withResolvers() }
    playback.volume.gain.value = this.volume
    playback.volume.connect(context.destination)
    this.playback = playback
    try {
      return await Promise.race([this.render(playback, audio, outputId), playback.stopped.promise])
    } finally {
      if (this.playback === playback) this.stop()
    }
  }

  stop(): void {
    const { playback } = this
    if (!playback) return
    this.playback = undefined
    // Silent at once, also if the sound begins only now. Closing takes longer.
    playback.volume.disconnect()
    playback.stopped.resolve(false)
    void playback.context.close().catch(() => undefined)
  }

  private async render({ context, volume }: Playback, audio: Uint8Array, outputId: string): Promise<true> {
    await context.setSinkId(outputId === UNKNOWN_DEFAULT_OUTPUT ? '' : outputId)
    const source = context.createBufferSource()
    source.buffer = await context.decodeAudioData(audio.slice().buffer)
    await context.resume()
    source.connect(volume)
    await new Promise<void>((resolve) => {
      source.onended = () => resolve()
      source.start()
    })
    // The last samples have left the page, but a wireless device still has to play them.
    await new Promise((resolve) => setTimeout(resolve, context.outputLatency * 1_000))
    return true
  }
}
