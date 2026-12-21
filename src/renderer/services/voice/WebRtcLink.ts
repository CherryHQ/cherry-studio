import { createOpenAiRealtimeProtocolDriver } from '@cherrystudio/voice-runtime/adapters'
import { loggerService } from '@logger'
import {
  formatRealtimeWorkUpdate,
  isBenignRealtimeProtocolError,
  parseRealtimeWorkToolCall,
  type VoiceRealtimeEvent
} from '@shared/ai/voice'
import type { InputFor, OutputFor } from '@shared/ipc/types'

import { awaitWithSignal, createTimeoutAbort, signalError } from './realtimeAbort'
import { RealtimeAudioOutput, rmsToNormalizedLevel } from './realtimeAudio'
import { VoiceDomainError, voiceService } from './VoiceService'

const logger = loggerService.withContext('WebRtcLink')
const WEBRTC_NEGOTIATION_TIMEOUT_MS = 10_000
const WEBRTC_DISCONNECT_GRACE_MS = 5_000
const WEBRTC_METER_INTERVAL_MS = 60
type RtcSetup = Extract<OutputFor<'ai.voice.realtime.start'>, { transport: 'webrtc' }>
type WorkAnnouncement = Extract<InputFor<'ai.voice.realtime.work'>, { action: 'announce' }>['update']

type Receive = (event: VoiceRealtimeEvent) => void

function bindOpenAiChannel(
  channel: RTCDataChannel,
  signal: AbortSignal,
  sessionId: string,
  receive: Receive,
  generation: () => number,
  beforeSubmitWork?: () => Promise<void>
) {
  const driver = createOpenAiRealtimeProtocolDriver(
    {},
    (payload) => {
      if (channel.readyState === 'open') channel.send(JSON.stringify(payload))
    },
    'webrtc'
  )
  channel.addEventListener(
    'message',
    ({ data }) => {
      if (typeof data === 'string') driver.handleServerMessage(data)
    },
    { signal }
  )
  const unsubscribe = driver.subscribe((event) => {
    switch (event.type) {
      case 'tool_call': {
        const parsed = parseRealtimeWorkToolCall(event.call.name, event.call.argumentsJson)
        if (!parsed.ok) {
          if (!signal.aborted) {
            driver.submitToolResult(
              event.call.callId,
              JSON.stringify({ ok: false, status: 'error', error: parsed.error })
            )
          }
          break
        }
        const prepare =
          parsed.command.action === 'submit' && beforeSubmitWork
            ? beforeSubmitWork().catch(() => undefined)
            : Promise.resolve()
        void prepare
          .then(() =>
            voiceService.controlRealtimeWork({
              sessionId: sessionId,
              ...parsed.command
            })
          )
          .then((result) => {
            if (!signal.aborted) driver.submitToolResult(event.call.callId, JSON.stringify(result))
          })
          .catch(() => {
            if (!signal.aborted) {
              driver.submitToolResult(
                event.call.callId,
                JSON.stringify({ ok: false, status: 'error', error: 'Work control failed.' })
              )
            }
          })
        break
      }
      case 'barge_in':
        if (event.stage === 'confirmed')
          receive({
            type: 'barge_in',
            generation: generation() + 1,
            responseId: event.responseId,
            itemId: event.itemId
          })
        break
      case 'audio':
        break
      case 'error':
        logger.warn('OpenAI WebRTC protocol error', {
          code: event.error.code,
          message: event.error.message
        })
        if (isBenignRealtimeProtocolError(event.error.message)) break
        receive({ type: 'error', reason: 'operation_failed' })
        break
      default:
        receive(event)
    }
  })
  signal.addEventListener('abort', unsubscribe, { once: true })
  return driver
}

export class WebRtcLink {
  readonly output = new RealtimeAudioOutput(document.createElement('audio'))
  private readonly peer = new RTCPeerConnection()
  private readonly abort = new AbortController()
  private established = false
  private inputLevel = 0
  private outputLevel = 0

  readonly getInputLevel = (): number => this.inputLevel
  readonly getOutputLevel = (): number => this.outputLevel

  close() {
    this.inputLevel = 0
    this.outputLevel = 0
    this.abort.abort()
    this.peer.close()
  }

  private startAudioMeter(sender: RTCRtpSender, getReceiver: () => RTCRtpReceiver | undefined) {
    const { signal } = this.abort
    if (typeof sender.getStats !== 'function') return
    let polling = false
    const poll = () => {
      if (polling || signal.aborted) return
      polling = true
      const receiver = getReceiver()
      const reads: Promise<RTCStatsReport>[] = [sender.getStats()]
      if (receiver?.getStats) reads.push(receiver.getStats())
      void Promise.all(reads)
        .then(([senderStats, receiverStats]) => {
          if (signal.aborted) return
          let nextInput = 0
          let nextOutput = 0
          senderStats.forEach((report: Record<string, unknown>) => {
            if (report.type === 'media-source' && report.kind === 'audio' && typeof report.audioLevel === 'number') {
              nextInput = Math.max(nextInput, rmsToNormalizedLevel(report.audioLevel))
            }
          })
          receiverStats?.forEach((report: Record<string, unknown>) => {
            if (report.type === 'inbound-rtp' && report.kind === 'audio' && typeof report.audioLevel === 'number') {
              nextOutput = Math.max(nextOutput, rmsToNormalizedLevel(report.audioLevel))
            }
          })
          this.inputLevel = nextInput
          this.outputLevel = nextOutput
        })
        .catch(() => undefined)
        .finally(() => {
          polling = false
        })
    }
    poll()
    const timer = setInterval(poll, WEBRTC_METER_INTERVAL_MS)
    signal.addEventListener(
      'abort',
      () => {
        clearInterval(timer)
      },
      { once: true }
    )
  }

  async connect(
    setup: RtcSetup,
    stream: MediaStream,
    track: MediaStreamTrack,
    outputDeviceId: string | null,
    parent: AbortSignal,
    receive: Receive,
    generation: () => number,
    recover: () => void,
    beforeSubmitWork?: () => Promise<void>
  ) {
    const { peer, output } = this
    const { signal } = this.abort
    const channel = peer.createDataChannel('oai-events')
    const driver = bindOpenAiChannel(channel, signal, setup.sessionId, receive, generation, beforeSubmitWork)
    const sender = peer.addTrack(track, stream)
    let remoteReceiver: RTCRtpReceiver | undefined
    peer.addEventListener(
      'track',
      (event) => {
        remoteReceiver = event.receiver
        output.attachRemoteTrack(event.track)
      },
      { signal }
    )
    const negotiationTimeout = createTimeoutAbort(AbortSignal.any([parent, signal]), WEBRTC_NEGOTIATION_TIMEOUT_MS)
    const negotiation = negotiationTimeout.signal
    let step = 'output_start'
    const ready = Promise.withResolvers<void>()
    let disconnectTimer: ReturnType<typeof setTimeout> | undefined
    const clearDisconnectTimer = () => {
      if (disconnectTimer !== undefined) {
        clearTimeout(disconnectTimer)
        disconnectTimer = undefined
      }
    }
    signal.addEventListener('abort', clearDisconnectTimer, { once: true })
    const failed = (cause: string) => {
      clearDisconnectTimer()
      logger.warn('WebRTC link interrupted', {
        cause,
        connectionState: peer.connectionState,
        channelState: channel.readyState,
        established: this.established
      })
      if (this.established) recover()
      else ready.reject(new VoiceDomainError('operation_failed'))
    }
    const isConnected = () =>
      peer.connectionState === 'connected' ||
      peer.iceConnectionState === 'connected' ||
      peer.iceConnectionState === 'completed'
    const isDisconnected = () => peer.connectionState === 'disconnected' || peer.iceConnectionState === 'disconnected'
    const isFailed = () =>
      peer.connectionState === 'failed' ||
      peer.connectionState === 'closed' ||
      peer.iceConnectionState === 'failed' ||
      peer.iceConnectionState === 'closed'
    const check = () => {
      if (isFailed()) {
        const failedState =
          peer.connectionState === 'failed' || peer.connectionState === 'closed'
            ? peer.connectionState
            : peer.iceConnectionState
        failed(`peer_${failedState}`)
        return
      }
      if (isDisconnected()) {
        if (this.established && disconnectTimer === undefined) {
          logger.warn('WebRTC transiently disconnected, waiting for ICE recovery', {
            graceMs: WEBRTC_DISCONNECT_GRACE_MS
          })
          disconnectTimer = setTimeout(() => {
            disconnectTimer = undefined
            if (!signal.aborted && isDisconnected()) {
              failed('ice_disconnect_timeout')
            }
          }, WEBRTC_DISCONNECT_GRACE_MS)
        }
        return
      }
      if (isConnected()) {
        if (disconnectTimer !== undefined) {
          clearDisconnectTimer()
          logger.info('WebRTC connection recovered from transient disconnect')
        }
        if (channel.readyState === 'open') ready.resolve()
      }
    }
    peer.addEventListener('connectionstatechange', check, { signal })
    peer.addEventListener('iceconnectionstatechange', check, { signal })
    channel.addEventListener('open', check, { signal })
    channel.addEventListener('close', () => failed('channel_closed'), { signal })
    channel.addEventListener('error', () => failed('channel_error'), { signal })
    const abortReady = () => {
      if (!parent.aborted && !signal.aborted) {
        logger.warn('WebRTC negotiation timed out', {
          step,
          connectionState: peer.connectionState,
          iceConnectionState: peer.iceConnectionState,
          channelState: channel.readyState
        })
      }
      ready.reject(signalError(negotiation.reason))
    }
    negotiation.addEventListener('abort', abortReady, { once: true })
    try {
      await Promise.all([
        ready.promise,
        (async () => {
          await awaitWithSignal(output.start(outputDeviceId), negotiation)
          step = 'create_offer'
          const offer = await awaitWithSignal(peer.createOffer(), negotiation)
          step = 'set_local_desc'
          await awaitWithSignal(peer.setLocalDescription(offer), negotiation)
          step = 'sdp_fetch'
          const response = await fetch(setup.callsUrl, {
            method: 'POST',
            headers: { Authorization: `Bearer ${setup.clientSecret}`, 'Content-Type': 'application/sdp' },
            body: offer.sdp,
            redirect: 'error',
            signal: negotiation
          })
          if (!response.ok) throw new VoiceDomainError('operation_failed')
          step = 'sdp_body'
          const answer = await awaitWithSignal(response.text(), negotiation)
          step = 'set_remote_desc'
          await awaitWithSignal(peer.setRemoteDescription({ type: 'answer', sdp: answer }), negotiation)
          step = 'ice_and_channel'
          check()
        })()
      ])
    } finally {
      negotiation.removeEventListener('abort', abortReady)
      negotiationTimeout.dispose()
    }
    negotiation.throwIfAborted()
    this.established = true
    this.startAudioMeter(sender, () => remoteReceiver)
    return {
      replaceMicrophone: async (_stream: MediaStream, track: MediaStreamTrack) => {
        await sender.replaceTrack(track)
      },
      announce: (update: WorkAnnouncement) => driver.sendText(formatRealtimeWorkUpdate(update), 'system'),
      interrupt: () => driver.interrupt()
    }
  }
}
