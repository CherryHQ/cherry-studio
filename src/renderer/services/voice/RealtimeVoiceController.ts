import { loggerService } from '@logger'
import {
  RealtimeTurnOrder,
  upsertRealtimeTurn,
  REALTIME_END_MAX_TURNS,
  REALTIME_TURN_MAX_TEXT_LENGTH,
  type VoiceRealtimeEvent,
  type VoiceRealtimePhase,
  type VoiceRealtimeTurn
} from '@shared/ai/voice'
import type { VoiceErrorReason } from '@shared/ipc/errors/voice'
import type { InputFor, OutputFor } from '@shared/ipc/types'

import { PcmCapture } from './PcmCapture'
import { awaitWithSignal, createTimeoutAbort } from './realtimeAbort'
import {
  createAnalyserLevelReader,
  encodePcm16,
  playReadyChime,
  primeAudioOutput,
  RealtimeAudioOutput
} from './realtimeAudio'
import { RealtimeMicrophone } from './RealtimeMicrophone'
import { toVoiceDomainError, VoiceDomainError, voiceService } from './VoiceService'
import { WebRtcLink } from './WebRtcLink'

const logger = loggerService.withContext('RealtimeVoiceController')
type StartInput = InputFor<'ai.voice.realtime.start'>
type RtcSetup = Extract<OutputFor<'ai.voice.realtime.start'>, { transport: 'webrtc' }>
type WorkAnnouncement = Extract<InputFor<'ai.voice.realtime.work'>, { action: 'announce' }>['update']

export type RealtimeVoiceOptions = Omit<StartInput, 'sessionId' | 'reconnect'> & {
  microphoneDeviceId?: string | null
  outputDeviceId?: string | null
}

export interface RealtimeVoiceSnapshot {
  sessionId?: string
  phase: VoiceRealtimePhase
  transport?: 'ws' | 'webrtc'
  muted: boolean
  outputMuted: boolean
  userSpeaking?: boolean
  getInputLevel?: () => number
  getOutputLevel?: () => number
  turns: readonly VoiceRealtimeTurn[]
  userTranscript: string
  assistantTranscript: string
  error?: VoiceErrorReason
}

type Link = {
  replaceMicrophone(stream: MediaStream, track: MediaStreamTrack): void | Promise<void>
  announce(update: WorkAnnouncement): void
  interrupt(): void | Promise<void>
}

const DEFERRED_SYNC_TIMEOUT_MS = 2500

type Call = {
  input: StartInput
  microphoneDeviceId: string | null
  outputDeviceId: string | null
  abort: AbortController
  admitted: boolean
  mic: RealtimeMicrophone
  capture?: PcmCapture
  output?: RealtimeAudioOutput
  link?: Link
  disconnect?: () => void
  unsubscribe?: () => void
  recovering: boolean
  startupDisconnected?: boolean
  generation: number
  order: RealtimeTurnOrder
  waitingForBargeIn: boolean
  chimePlayed: boolean
  pendingAnnouncement?: WorkAnnouncement
  deferredSyncTurns: Map<string, VoiceRealtimeTurn>
  deferredSyncTimer?: ReturnType<typeof setTimeout>
  pendingTurns: Map<string, VoiceRealtimeTurn>
  pendingTurnSyncs: Set<Promise<void>>
}

function splitTurnForIpc(turn: VoiceRealtimeTurn): VoiceRealtimeTurn[] {
  const trimmed = turn.text.trim()
  if (!trimmed) return []
  if (trimmed.length <= REALTIME_TURN_MAX_TEXT_LENGTH) return [{ ...turn, text: trimmed }]
  const chunks: VoiceRealtimeTurn[] = []
  const baseId = turn.id.slice(0, 112)
  for (let offset = 0, part = 0; offset < trimmed.length; offset += REALTIME_TURN_MAX_TEXT_LENGTH, part += 1) {
    chunks.push({
      ...turn,
      id: part === 0 ? turn.id : `${baseId}#${part}`,
      text: trimmed.slice(offset, offset + REALTIME_TURN_MAX_TEXT_LENGTH)
    })
  }
  return chunks
}

const initialSnapshot: RealtimeVoiceSnapshot = {
  phase: 'idle',
  muted: false,
  outputMuted: false,
  turns: [],
  userTranscript: '',
  assistantTranscript: ''
}

export class RealtimeVoiceController {
  private snapshot = initialSnapshot
  private readonly listeners = new Set<() => void>()
  private call?: Call
  private ending?: Promise<OutputFor<'ai.voice.realtime.end'>>
  private lastSessionId?: string

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): RealtimeVoiceSnapshot => this.snapshot

  getSessionId = (): string | undefined => this.call?.input.sessionId ?? this.lastSessionId

  async start({ microphoneDeviceId, outputDeviceId, ...input }: RealtimeVoiceOptions): Promise<void> {
    if (this.call || this.ending) throw new VoiceDomainError('busy')
    const sessionId = crypto.randomUUID()
    this.lastSessionId = sessionId
    const abort = new AbortController()
    const call: Call = {
      input: { ...input, sessionId },
      microphoneDeviceId: microphoneDeviceId ?? null,
      outputDeviceId: outputDeviceId ?? null,
      abort,
      admitted: false,
      recovering: false,
      mic: new RealtimeMicrophone(
        abort.signal,
        () => call.link,
        () => this.snapshot.muted,
        () => {
          if (call.link) this.fail(call, 'microphone_unavailable')
        }
      ),
      generation: 0,
      order: new RealtimeTurnOrder(),
      waitingForBargeIn: false,
      chimePlayed: false,
      pendingAnnouncement: undefined,
      deferredSyncTurns: new Map(),
      pendingTurns: new Map(),
      pendingTurnSyncs: new Set()
    }
    this.call = call
    this.snapshot = initialSnapshot
    this.publish({ sessionId, phase: 'connecting' })
    call.unsubscribe = voiceService.subscribeRealtime((payload) => {
      if (payload.sessionId === sessionId && this.call === call) this.receive(call, payload.event)
    })
    let stage = 'start_ipc'
    // Start inaudible audio output in parallel with startRealtime so the output device is active
    // before microphone capture opens (avoids macOS CoreAudio input-before-output HAL stalls).
    const outputPrimer = primeAudioOutput(call.outputDeviceId)
    try {
      call.abort.signal.throwIfAborted()
      const setup = await voiceService.startRealtime(call.input, call.abort.signal)
      if (call.abort.signal.aborted) {
        // Release Main's newly acquired lease when hang-up raced the in-flight start IPC.
        await voiceService
          .endRealtime({ sessionId })
          .catch(() => voiceService.discardSession(sessionId).catch(() => undefined))
        throw new VoiceDomainError('aborted')
      }
      call.admitted = true
      await awaitWithSignal(outputPrimer, call.abort.signal)
      if (setup.transport === 'ws') {
        // Initialize WebAudio graphs before getUserMedia switches Bluetooth profiles on macOS.
        call.output = new RealtimeAudioOutput()
        call.capture = this.createCapture(call)
      }
      stage = 'microphone'
      const track = await call.mic.start(microphoneDeviceId)
      if (setup.transport === 'webrtc') {
        try {
          stage = 'webrtc'
          await this.openWebRtc(call, track, setup)
          return
        } catch (error) {
          this.closeLink(call)
          call.abort.signal.throwIfAborted()
          logger.warn('WebRTC setup failed, falling back to WebSocket', {
            reason: error instanceof Error ? error.message : String(error)
          })
          call.generation = 0
          this.publish({ phase: 'reconnecting' })
          stage = 'ws_fallback'
          await voiceService.startRealtime(
            {
              ...call.input,
              preferWebRtc: false,
              reconnect: true
            },
            call.abort.signal
          )
          call.abort.signal.throwIfAborted()
          stage = 'ws_audio'
          await this.openWebSocket(call)
          return
        }
      }
      stage = 'ws_audio'
      await this.openWebSocket(call)
    } catch (error) {
      const failure = toVoiceDomainError(error)
      const logPayload = {
        stage,
        reason: failure.reason,
        message: error instanceof Error ? error.message : String(error)
      }
      if (failure.reason === 'aborted') logger.debug('Realtime voice start aborted', logPayload)
      else logger.warn('Realtime voice start failed', logPayload)
      if (this.call === call) {
        this.release(call)
        this.publish({ phase: 'error', error: failure.reason })
        await voiceService.discardSession(sessionId).catch(() => undefined)
      }
      throw failure
    } finally {
      void outputPrimer.then((release) => release())
    }
  }

  end(terminalError?: VoiceErrorReason): Promise<OutputFor<'ai.voice.realtime.end'>> {
    if (this.ending) return this.ending
    const call = this.call
    if (!call) return Promise.resolve({})
    this.commitUser()
    this.finishAssistant(call)
    const { sessionId } = call.input
    const ending = call.admitted
      ? (async () => {
          const unsynced = await this.flushPendingTurns(call, REALTIME_END_MAX_TURNS)
          if (unsynced.length > REALTIME_END_MAX_TURNS) {
            logger.warn('Dropping overflow unsynced realtime turns after IPC sync failure', {
              dropped: unsynced.length - REALTIME_END_MAX_TURNS
            })
          }
          return voiceService.endRealtime({
            sessionId,
            ...(unsynced.length ? { turns: unsynced.slice(-REALTIME_END_MAX_TURNS) } : {})
          })
        })()
      : voiceService.discardSession(sessionId).then(() => ({}))
    this.ending = ending.finally(() => {
      this.ending = undefined
    })
    this.release(call)
    this.publish(terminalError ? { phase: 'error', error: terminalError } : { phase: 'closed' })
    return this.ending
  }

  setMuted(muted: boolean): void {
    if (muted && !this.snapshot.muted && this.call?.link && this.snapshot.transport === 'ws') {
      void voiceService
        .writeRealtimeAudio({ sessionId: this.call.input.sessionId, audioStreamEnd: true })
        .catch(() => undefined)
    }
    this.call?.mic.setMuted(muted)
    this.publish({ muted, ...(muted && this.snapshot.userSpeaking && { userSpeaking: false }) })
  }

  setOutputMuted(outputMuted: boolean): void {
    this.call?.output?.setMuted(outputMuted)
    this.publish({ outputMuted })
  }

  async interrupt(): Promise<void> {
    await this.call?.link?.interrupt()
  }

  private publish(patch: Partial<RealtimeVoiceSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of this.listeners) listener()
  }

  private clearDeferredSyncTimer(call: Call): void {
    if (call.deferredSyncTimer) {
      clearTimeout(call.deferredSyncTimer)
      call.deferredSyncTimer = undefined
    }
  }

  private dispatchTurnToMain(call: Call, turn: VoiceRealtimeTurn): void {
    const chunks = splitTurnForIpc(turn)
    for (const safeTurn of chunks) {
      call.pendingTurns.set(safeTurn.id, safeTurn)
      const sync = voiceService
        .recordRealtimeTurn({ sessionId: call.input.sessionId, turn: safeTurn })
        .then(() => {
          if (call.pendingTurns.get(safeTurn.id) === safeTurn) call.pendingTurns.delete(safeTurn.id)
        })
        .catch(() => undefined)
        .finally(() => {
          call.pendingTurnSyncs.delete(sync)
        })
      call.pendingTurnSyncs.add(sync)
    }
  }

  private flushDeferredSyncTurns(call: Call, force = false): void {
    if (call.deferredSyncTurns.size === 0) {
      this.clearDeferredSyncTimer(call)
      return
    }
    const earliestPending = force ? undefined : call.order.earliestPendingSequence()
    const ready = [...call.deferredSyncTurns.values()]
      .filter((turn) => earliestPending === undefined || (turn.sequence ?? Number.MAX_SAFE_INTEGER) < earliestPending)
      .sort((a, b) => (a.sequence ?? Number.MAX_SAFE_INTEGER) - (b.sequence ?? Number.MAX_SAFE_INTEGER))
    for (const turn of ready) {
      call.deferredSyncTurns.delete(turn.id)
      this.dispatchTurnToMain(call, turn)
    }
    if (force && ready.length > 0) {
      const maxSeq = Math.max(...ready.map((t) => t.sequence ?? -1))
      if (maxSeq >= 0) call.order.dropPendingBefore(maxSeq)
    }
    if (call.deferredSyncTurns.size === 0) {
      this.clearDeferredSyncTimer(call)
    }
  }

  private syncTurnToMain(call: Call | undefined, turn: VoiceRealtimeTurn): void {
    if (!call?.admitted || this.snapshot.transport !== 'webrtc') return
    const earliestPending = call.order.earliestPendingSequence()
    if (earliestPending !== undefined && turn.sequence !== undefined && turn.sequence > earliestPending) {
      call.deferredSyncTurns.set(turn.id, turn)
      call.deferredSyncTimer ??= setTimeout(() => {
        call.deferredSyncTimer = undefined
        this.flushDeferredSyncTurns(call, true)
      }, DEFERRED_SYNC_TIMEOUT_MS)
      return
    }
    this.dispatchTurnToMain(call, turn)
    this.flushDeferredSyncTurns(call, false)
  }

  private async flushPendingTurns(call: Call, keep: number) {
    this.flushDeferredSyncTurns(call, true)
    await Promise.allSettled([...call.pendingTurnSyncs])
    for (const turn of call.pendingTurns.values()) {
      if (call.pendingTurns.size <= keep) break
      try {
        await voiceService.recordRealtimeTurn({ sessionId: call.input.sessionId, turn })
        if (call.pendingTurns.get(turn.id) === turn) call.pendingTurns.delete(turn.id)
      } catch (error) {
        if (!keep) throw error
      }
    }
    return [...call.pendingTurns.values()]
  }

  private addTurn(turn?: VoiceRealtimeTurn): void {
    if (!turn) return
    const turns = [...this.snapshot.turns]
    const saved = upsertRealtimeTurn(turns, turn)
    this.publish({ turns })
    this.syncTurnToMain(this.call, saved)
  }

  private commitUser(itemId?: string): void {
    const text = this.snapshot.userTranscript.trim()
    if (text && this.call) this.addTurn(this.call.order.create('user', text, false, itemId))
    if (this.snapshot.userTranscript) this.publish({ userTranscript: '' })
  }

  private finishAssistant(call: Call, interrupted = false, turnId?: string): void {
    this.addTurn(call.order.finishAssistant(interrupted, turnId))
    if (this.snapshot.assistantTranscript) this.publish({ assistantTranscript: '' })
  }

  private flushAnnouncement(call: Call): void {
    if (
      !call.link ||
      !call.pendingAnnouncement ||
      this.snapshot.phase !== 'listening' ||
      this.snapshot.userTranscript ||
      this.snapshot.assistantTranscript ||
      this.snapshot.userSpeaking ||
      call.waitingForBargeIn ||
      call.output?.playing
    )
      return
    const update = call.pendingAnnouncement
    call.pendingAnnouncement = undefined
    call.link.announce(update)
  }

  private flushPlayback(call: Call, truncateItemId?: string): void {
    if (truncateItemId) {
      void voiceService
        .interruptRealtime({
          sessionId: call.input.sessionId,
          audioEndMs: call.output?.playedMs() ?? 0,
          truncateItemId
        })
        .catch(() => undefined)
    }
    call.output?.flush()
  }

  private createCapture(call: Call): PcmCapture {
    const { sessionId } = call.input
    return new PcmCapture(
      async ({ samples }) => {
        if (call.link && !this.snapshot.muted) {
          await voiceService.writeRealtimeAudio({ sessionId, pcm16: encodePcm16(samples) })
        }
      },
      () => this.fail(call, 'recording_failed'),
      () => undefined
    )
  }

  private async openWebSocket(call: Call): Promise<void> {
    const { sessionId } = call.input
    call.abort.signal.throwIfAborted()
    const output = (call.output ??= new RealtimeAudioOutput())
    output.setMuted(this.snapshot.outputMuted)
    const capture = (call.capture ??= this.createCapture(call))
    const stream = await call.mic.ensureLive(call.microphoneDeviceId)
    call.abort.signal.throwIfAborted()
    const startup = createTimeoutAbort(call.abort.signal, 12_000)
    try {
      await awaitWithSignal(
        Promise.all([output.start(call.outputDeviceId), capture.startWithStream(stream)]),
        startup.signal
      )
    } finally {
      startup.dispose()
    }
    call.abort.signal.throwIfAborted()
    if (call.startupDisconnected) throw new VoiceDomainError('operation_failed')
    call.link = {
      replaceMicrophone: (stream) => capture.replaceInput(stream),
      announce: (update) => {
        void voiceService.controlRealtimeWork({ sessionId, action: 'announce', update }).catch(() => undefined)
      },
      interrupt: async () => {
        const audioEndMs = output.playing ? output.playedMs() : undefined
        output.flush()
        call.waitingForBargeIn = true
        try {
          await voiceService.interruptRealtime({ sessionId, audioEndMs })
        } catch (error) {
          call.waitingForBargeIn = false
          throw error
        }
      }
    }
    this.publish({
      phase: 'listening',
      transport: 'ws',
      getInputLevel: createAnalyserLevelReader(capture.analyser),
      getOutputLevel: createAnalyserLevelReader(output.analyser),
      error: undefined
    })
    logger.info('Realtime voice connected', { transport: 'ws' })
    this.notifyReady(call)
    this.flushAnnouncement(call)
  }

  private async openWebRtc(call: Call, track: MediaStreamTrack, setup: RtcSetup): Promise<void> {
    const rtc = new WebRtcLink()
    call.disconnect = () => rtc.close()
    call.output = rtc.output
    rtc.output.setMuted(this.snapshot.outputMuted)
    call.link = await rtc.connect(
      setup,
      call.mic.stream,
      track,
      call.outputDeviceId,
      call.abort.signal,
      (event) => this.receive(call, event),
      () => this.recover(call),
      async () => {
        if (this.call !== call) return
        this.commitUser()
        this.finishAssistant(call)
        await this.flushPendingTurns(call, 0)
      }
    )
    call.abort.signal.throwIfAborted()
    this.publish({
      phase: 'listening',
      transport: 'webrtc',
      getInputLevel: rtc.getInputLevel,
      getOutputLevel: rtc.getOutputLevel,
      error: undefined
    })
    logger.info('Realtime voice connected', { transport: 'webrtc' })
    this.notifyReady(call)
    this.flushAnnouncement(call)
  }

  private notifyReady(call: Call): void {
    if (call.chimePlayed) return
    call.chimePlayed = true
    if (!this.snapshot.outputMuted) playReadyChime(call.outputDeviceId)
  }

  private receive(call: Call, event: VoiceRealtimeEvent): void {
    switch (event.type) {
      case 'closed':
        this.commitUser()
        this.finishAssistant(call, true)
        this.release(call)
        this.publish({ phase: 'closed' })
        break
      case 'error':
        if (event.recoverable) {
          if (!call.link) call.startupDisconnected = true
          else this.recover(call)
        } else {
          this.publish({ error: event.reason })
        }
        break
      case 'phase':
        if (!call.link || call.recovering) break
        if (call.output) {
          const defer = event.phase === 'listening' && call.output.playing
          call.output.onDrained = defer
            ? () => {
                this.publish({ phase: 'listening', error: undefined })
                this.flushAnnouncement(call)
              }
            : undefined
          if (defer) break
        }
        this.publish({
          phase: event.phase,
          ...(this.snapshot.error && { error: undefined }),
          ...((event.phase === 'thinking' || event.phase === 'speaking') &&
            this.snapshot.userSpeaking && { userSpeaking: false })
        })
        this.flushAnnouncement(call)
        break
      case 'speech_started':
        if (!this.snapshot.userSpeaking || this.snapshot.error) {
          this.publish({ userSpeaking: true, ...(this.snapshot.error && { error: undefined }) })
        }
        if (call.output?.playing) this.flushPlayback(call, event.truncateItemId)
        break
      case 'audio':
        if (
          this.snapshot.transport !== 'ws' ||
          !call.link ||
          call.waitingForBargeIn ||
          event.generation < call.generation
        )
          return
        if (event.generation > call.generation) {
          call.output?.flush()
          call.generation = event.generation
        }
        call.output?.enqueue(event.samples, event.sampleRate)
        break
      case 'barge_in': {
        const wasManual = call.waitingForBargeIn
        call.waitingForBargeIn = false
        call.generation = event.generation
        logger.debug('Realtime barge-in confirmed', {
          manual: wasManual,
          responseId: event.responseId,
          itemId: event.itemId
        })
        this.flushPlayback(call, wasManual ? undefined : event.truncateItemId)
        this.finishAssistant(call, true, event.responseId ?? event.itemId)
        this.publish({ phase: 'interrupted' })
        break
      }
      case 'turn_complete':
        this.finishAssistant(call, false, event.responseId ?? event.itemId)
        call.output?.completeTurn()
        break
      case 'input_committed':
        if (this.snapshot.userSpeaking) this.publish({ userSpeaking: false })
        call.order.reserve(event.itemId)
        break
      case 'user_transcript':
        this.publish({
          userTranscript: event.text,
          ...(event.final && this.snapshot.userSpeaking && { userSpeaking: false }),
          ...(this.snapshot.error && { error: undefined })
        })
        if (event.final) this.commitUser(event.itemId)
        else call.order.reserve(event.itemId)
        break
      case 'assistant_transcript': {
        this.publish({
          assistantTranscript: event.final ? '' : event.fullText,
          ...(this.snapshot.error && { error: undefined })
        })
        const finalTurn = call.order.updateAssistant(event)
        if (finalTurn) this.addTurn(finalTurn)
        break
      }
      case 'work_update': {
        if (event.announce && (event.status === 'success' || event.status === 'error')) {
          call.pendingAnnouncement = { status: event.status, summary: event.summary }
        }
        if (event.status === 'paused') call.pendingAnnouncement = undefined
        this.flushAnnouncement(call)
        break
      }
    }
  }

  private recover(call: Call): void {
    if (this.call !== call || !call.link || call.recovering) return
    call.recovering = true
    logger.warn('Recovering realtime voice connection', { previousTransport: this.snapshot.transport })
    this.commitUser()
    this.finishAssistant(call, true)
    this.closeLink(call)
    call.waitingForBargeIn = false
    call.generation = 0
    this.publish({
      phase: 'reconnecting',
      userSpeaking: false,
      getInputLevel: undefined,
      getOutputLevel: undefined
    })
    void (async () => {
      try {
        for (const [attempt, delay] of [0, 500, 1500].entries()) {
          if (delay) await new Promise<void>((resolve) => setTimeout(resolve, delay))
          if (call.abort.signal.aborted) return
          try {
            call.startupDisconnected = false
            // Main stops accepting renderer turns as soon as the socket takes ownership.
            if (call.pendingTurns.size) await this.flushPendingTurns(call, 0)
            if (call.abort.signal.aborted) return
            await voiceService.startRealtime(
              {
                ...call.input,
                preferWebRtc: false,
                reconnect: true
              },
              call.abort.signal
            )
            if (call.abort.signal.aborted) return
            const releasePrimer = call.mic.hasLiveTrack
              ? undefined
              : await awaitWithSignal(primeAudioOutput(call.outputDeviceId), call.abort.signal)
            try {
              await this.openWebSocket(call)
            } finally {
              releasePrimer?.()
            }
            return
          } catch (error) {
            logger.warn('Realtime voice reconnect attempt failed', {
              attempt: attempt + 1,
              message: error instanceof Error ? error.message : String(error)
            })
            this.closeLink(call)
          }
        }
        logger.warn('Realtime voice recovery exhausted, ending call')
        this.fail(call, 'operation_failed')
      } finally {
        call.recovering = false
      }
    })()
  }

  private fail(call: Call, reason: VoiceErrorReason): void {
    if (this.call !== call) return
    logger.warn('Realtime voice call failed', { reason, transport: this.snapshot.transport })
    void this.end(reason).catch(() => undefined)
  }

  private closeLink(call: Call): void {
    call.disconnect?.()
    call.disconnect = undefined
    call.link = undefined
    call.output?.close()
    call.output = undefined
    void call.capture?.cancel().catch(() => undefined)
    call.capture = undefined
  }

  private release(call: Call): void {
    this.call = undefined
    this.clearDeferredSyncTimer(call)
    call.deferredSyncTurns.clear()
    call.unsubscribe?.()
    call.abort.abort(new VoiceDomainError('aborted'))
    this.closeLink(call)
    call.mic.close()
    this.publish({
      userSpeaking: false,
      getInputLevel: undefined,
      getOutputLevel: undefined
    })
  }
}
