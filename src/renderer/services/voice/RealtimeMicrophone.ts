import { loggerService } from '@logger'

import { microphoneErrorReason } from './microphoneDevices'
import { awaitWithSignal, createTimeoutAbort } from './realtimeAbort'
import { stopMediaStream } from './realtimeAudio'
import { VoiceDomainError } from './VoiceService'

const logger = loggerService.withContext('RealtimeMicrophone')
const DEFAULT_MIC_FALLBACK_PROBE_MS = 5_000
const MIC_TOTAL_TIMEOUT_MS = 20_000

const BUILT_IN_MIC_PATTERN = /(built[- ]?in|macbook|internal|内置|内建)/i
const CONTINUITY_MIC_PATTERN = /iphone/i

async function findFallbackMicrophone(): Promise<Pick<MediaDeviceInfo, 'deviceId' | 'label'> | undefined> {
  if (typeof navigator.mediaDevices?.enumerateDevices !== 'function') return undefined
  try {
    const devices = await navigator.mediaDevices.enumerateDevices()
    const inputs = devices.filter((device) => device.kind === 'audioinput' && device.deviceId)
    const defaultDevice = inputs.find((device) => device.deviceId === 'default')
    const defaultGroupId = defaultDevice?.groupId || undefined
    const candidates = inputs.filter(
      (device) =>
        device.deviceId !== 'default' &&
        device.deviceId !== 'communications' &&
        (!defaultGroupId || device.groupId !== defaultGroupId)
    )
    if (!candidates.length) return undefined
    const score = (label: string) => {
      if (BUILT_IN_MIC_PATTERN.test(label)) return 0
      if (CONTINUITY_MIC_PATTERN.test(label)) return 2
      return 1
    }
    candidates.sort((a, b) => score(a.label) - score(b.label))
    return candidates[0]
  } catch {
    return undefined
  }
}

type MicrophoneLink = { replaceMicrophone(stream: MediaStream, track: MediaStreamTrack): void | Promise<void> }

export class RealtimeMicrophone {
  private current?: MediaStream
  private replacing = false
  constructor(
    private readonly signal: AbortSignal,
    private readonly link: () => MicrophoneLink | undefined,
    private readonly muted: () => boolean,
    private readonly failed: () => void
  ) {}

  get stream(): MediaStream {
    if (!this.current) throw new VoiceDomainError('microphone_unavailable')
    return this.current
  }

  async start(deviceId?: string | null) {
    const { stream, track } = await this.openMicrophone(deviceId, this.signal)
    this.adopt(stream, track)
    return track
  }

  setMuted(muted: boolean) {
    this.current?.getAudioTracks().forEach((track) => {
      track.enabled = !muted
    })
  }

  async replace(deviceId: string | null) {
    const link = this.link()
    if (!link || this.replacing) throw new VoiceDomainError('busy')
    this.replacing = true
    try {
      const { stream, track } = await this.openMicrophone(deviceId, this.signal)
      try {
        if (this.link() !== link || this.signal.aborted) throw new VoiceDomainError('aborted')
        track.enabled = !this.muted()
        await link.replaceMicrophone(stream, track)
        if (this.link() !== link) throw new VoiceDomainError('aborted')
      } catch (error) {
        stopMediaStream(stream)
        throw error
      }
      this.adopt(stream, track)
    } finally {
      this.replacing = false
    }
  }

  close() {
    const stream = this.current
    this.current = undefined
    stopMediaStream(stream)
  }

  private adopt(stream: MediaStream, track: MediaStreamTrack) {
    if (this.signal.aborted) {
      stopMediaStream(stream)
      throw new VoiceDomainError('aborted')
    }
    this.close()
    this.current = stream
    track.enabled = !this.muted()
    track.addEventListener(
      'ended',
      () => {
        if (this.current !== stream || this.replacing) return
        void this.replace(null).catch(() => {
          if (this.current === stream && !this.signal.aborted) this.failed()
        })
      },
      { signal: this.signal, once: true }
    )
  }
  private async requestMicrophoneStream(
    deviceId: string | null | undefined,
    abortSignal: AbortSignal,
    timeoutMs: number
  ) {
    const timeout = createTimeoutAbort(abortSignal, timeoutMs)
    const { signal } = timeout
    try {
      const pending = navigator.mediaDevices
        .getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            ...(deviceId && { deviceId: { exact: deviceId } })
          },
          video: false
        })
        .then(
          (stream) => {
            if (signal.aborted) stopMediaStream(stream)
            return stream
          },
          (error: unknown) => {
            throw new VoiceDomainError(microphoneErrorReason(error))
          }
        )
      const stream = await awaitWithSignal(pending, signal)
      const track = stream.getAudioTracks()[0]
      if (!track || track.readyState === 'ended') {
        stopMediaStream(stream)
        throw new VoiceDomainError('microphone_unavailable')
      }
      return { stream, track }
    } finally {
      timeout.dispose()
    }
  }

  private async openMicrophone(deviceId: string | null | undefined, abortSignal: AbortSignal) {
    if (deviceId || typeof navigator.mediaDevices?.enumerateDevices !== 'function') {
      return this.requestMicrophoneStream(deviceId, abortSignal, MIC_TOTAL_TIMEOUT_MS)
    }
    const totalTimeout = createTimeoutAbort(abortSignal, MIC_TOTAL_TIMEOUT_MS)
    const probeTimeout = createTimeoutAbort(totalTimeout.signal, DEFAULT_MIC_FALLBACK_PROBE_MS)
    const defaultPending = navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      },
      video: false
    })
    let defaultClaimed = false
    try {
      let stream: MediaStream
      try {
        stream = await awaitWithSignal(defaultPending, probeTimeout.signal)
      } catch (error) {
        const isProbeTimeout =
          error instanceof VoiceDomainError &&
          error.reason === 'timeout' &&
          !totalTimeout.signal.aborted &&
          !abortSignal.aborted
        if (!isProbeTimeout) throw error
        const fallback = await awaitWithSignal(findFallbackMicrophone(), totalTimeout.signal)
        if (fallback && !totalTimeout.signal.aborted) {
          defaultClaimed = true
          void defaultPending.then(stopMediaStream, () => undefined)
          logger.warn('Default microphone getUserMedia hung, switching to fallback input device', {
            label: fallback.label || 'fallback'
          })
          return await this.requestMicrophoneStream(
            fallback.deviceId,
            totalTimeout.signal,
            MIC_TOTAL_TIMEOUT_MS - DEFAULT_MIC_FALLBACK_PROBE_MS
          )
        }
        stream = await awaitWithSignal(defaultPending, totalTimeout.signal)
      }
      const track = stream.getAudioTracks()[0]
      if (!track || track.readyState === 'ended') throw new VoiceDomainError('microphone_unavailable')
      defaultClaimed = true
      return { stream, track }
    } catch (error) {
      if (error instanceof VoiceDomainError) throw error
      throw new VoiceDomainError(microphoneErrorReason(error))
    } finally {
      if (!defaultClaimed) void defaultPending.then(stopMediaStream, () => undefined)
      probeTimeout.dispose()
      totalTimeout.dispose()
    }
  }
}
