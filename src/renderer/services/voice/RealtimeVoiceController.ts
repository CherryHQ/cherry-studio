import { loggerService } from '@logger'
import {
  RealtimeTurnOrder,
  upsertRealtimeTurn,
  REALTIME_END_MAX_TURNS,
  REALTIME_TURN_MAX_TEXT_LENGTH,
  type VoiceRealtimeEvent,
  type VoiceRealtimePhase,
  type VoiceRealtimeTurn,
  type VoiceRealtimeWorkState
} from '@shared/ai/voice'
import type { VoiceErrorReason } from '@shared/ipc/errors/voice'
import type { InputFor, OutputFor } from '@shared/ipc/types'

import { PcmCapture } from './PcmCapture'
import { awaitWithSignal, createTimeoutAbort } from './realtimeAbort'
import { encodePcm16, playReadyChime, RealtimeAudioOutput } from './realtimeAudio'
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
  phase: VoiceRealtimePhase
  transport?: 'ws' | 'webrtc'
  supportsWork: boolean
  workState?: VoiceRealtimeWorkState
  muted: boolean
  outputMuted: boolean
  outputDeviceId: string | null
  inputAnalyser?: AnalyserNode
  outputAnalyser?: AnalyserNode
  turns: readonly VoiceRealtimeTurn[]
  userTranscript: string
  assistantTranscript: string
  error?: VoiceErrorReason
}

type Link = {
  replaceMicrophone(stream: MediaStream, track: MediaStreamTrack): void | Promise<void>
  sendText(text: string): void | Promise<void>
  announce(update: WorkAnnouncement): void
  interrupt(): void | Promise<void>
}

type Call = {
  input: StartInput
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
  userSpeaking: boolean
  chimePlayed: boolean
  pendingAnnouncement?: WorkAnnouncement
  pendingTurns: Map<string, VoiceRealtimeTurn>
  pendingTurnSyncs: Set<Promise<void>>
  lastDraftId?: string
  lastDraftSyncedAt: number
  draftSyncTimer?: ReturnType<typeof setTimeout>
}

const DRAFT_CHECKPOINT_INTERVAL_MS = 350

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
  supportsWork: false,
  muted: false,
  outputMuted: false,
  outputDeviceId: null,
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
      abort,
      admitted: false,
      recovering: false,
      mic: new RealtimeMicrophone(
        abort.signal,
        () => call.link,
        () => this.snapshot.muted,
        () => this.fail(call, 'microphone_unavailable')
      ),
      generation: 0,
      order: new RealtimeTurnOrder(),
      waitingForBargeIn: false,
      userSpeaking: false,
      chimePlayed: false,
      pendingTurns: new Map(),
      pendingTurnSyncs: new Set(),
      lastDraftSyncedAt: 0
    }
    this.call = call
    this.snapshot = initialSnapshot
    this.publish({ phase: 'connecting', outputDeviceId: outputDeviceId ?? null })
    call.unsubscribe = voiceService.subscribeRealtime((payload) => {
      if (payload.sessionId === sessionId && this.call === call) this.receive(call, payload.event)
    })
    let stage = 'start_ipc'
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
          const fallback = await voiceService.startRealtime(
            {
              ...call.input,
              preferWebRtc: false,
              reconnect: true
            },
            call.abort.signal
          )
          if (call.abort.signal.aborted) {
            await voiceService
              .endRealtime({ sessionId })
              .catch(() => voiceService.discardSession(sessionId).catch(() => undefined))
            throw new VoiceDomainError('aborted')
          }
          stage = 'ws_audio'
          await this.openWebSocket(call, Boolean(fallback.supportsWork))
          return
        }
      }
      stage = 'ws_audio'
      await this.openWebSocket(call, Boolean(setup.supportsWork))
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
          const result = await voiceService.endRealtime({
            sessionId,
            ...(unsynced.length ? { turns: unsynced.slice(-REALTIME_END_MAX_TURNS) } : {})
          })
          return unsynced.length > REALTIME_END_MAX_TURNS ? { ...result, persistFailed: true } : result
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
    this.publish({ muted })
  }

  setOutputMuted(outputMuted: boolean): void {
    this.call?.output?.setMuted(outputMuted)
    this.publish({ outputMuted })
  }

  async setOutputDevice(deviceId: string | null): Promise<void> {
    await this.call?.output?.setSink(deviceId)
    this.publish({ outputDeviceId: deviceId })
  }

  async setMicrophoneDevice(deviceId: string | null): Promise<void> {
    const call = this.call
    if (!call) throw new VoiceDomainError('busy')
    await call.mic.replace(deviceId)
  }

  async interrupt(): Promise<void> {
    await this.call?.link?.interrupt()
  }

  async sendText(text: string): Promise<void> {
    const task = text.trim()
    if (!task) return
    const call = this.call
    if (!call?.link || task.length > 10_000) throw new VoiceDomainError('invalid_request')
    await call.link.sendText(task)
    if (this.call === call) {
      this.commitUser()
      this.addTurn(call.order.create('user', task))
    }
  }

  async handOffToAgent(): Promise<boolean> {
    const call = this.call
    if (!call || !this.snapshot.supportsWork) return false
    const entries = [
      ...this.snapshot.turns.map((turn) => `${turn.role === 'user' ? 'User' : 'Assistant'}: ${turn.text.trim()}`),
      ...(this.snapshot.userTranscript.trim() ? [`User: ${this.snapshot.userTranscript.trim()}`] : []),
      ...(this.snapshot.assistantTranscript.trim() ? [`Assistant: ${this.snapshot.assistantTranscript.trim()}`] : [])
    ].filter(Boolean)
    if (!entries.length) return false
    const body = entries.join('\n')
    const header = 'Follow up on this voice conversation in the session:\n\n'
    const maxBody = 10_000 - header.length
    const instruction = header + (body.length > maxBody ? body.slice(body.length - maxBody) : body)
    const result = await voiceService.controlRealtimeWork({
      sessionId: call.input.sessionId,
      action: 'submit',
      mode: 'follow-up',
      instruction
    })
    return result.ok
  }

  async stopWork(): Promise<void> {
    const call = this.call
    if (!call || !this.snapshot.supportsWork) return
    await voiceService.controlRealtimeWork({
      sessionId: call.input.sessionId,
      action: 'stop'
    })
  }

  private publish(patch: Partial<RealtimeVoiceSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of this.listeners) listener()
  }

  private syncTurnToMain(call: Call | undefined, turn: VoiceRealtimeTurn): void {
    if (!call?.admitted || this.snapshot.transport !== 'webrtc') return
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

  private clearDraftSyncTimer(call: Call): void {
    if (call.draftSyncTimer) {
      clearTimeout(call.draftSyncTimer)
      call.draftSyncTimer = undefined
    }
  }

  // Checkpoint partial WebRTC captions to Main so unexpected sleep/window-close preserves displayed text.
  private checkpointAssistantDraft(call: Call, draft?: VoiceRealtimeTurn): void {
    if (!draft || !call.admitted || this.snapshot.transport !== 'webrtc') return
    const now = Date.now()
    const isNewDraft = call.lastDraftId !== draft.id
    if (isNewDraft || now - call.lastDraftSyncedAt >= DRAFT_CHECKPOINT_INTERVAL_MS) {
      this.clearDraftSyncTimer(call)
      call.lastDraftId = draft.id
      call.lastDraftSyncedAt = now
      this.syncTurnToMain(call, draft)
      return
    }
    if (!call.draftSyncTimer) {
      const waitMs = Math.max(0, DRAFT_CHECKPOINT_INTERVAL_MS - (now - call.lastDraftSyncedAt))
      call.draftSyncTimer = setTimeout(() => {
        call.draftSyncTimer = undefined
        if (this.call !== call) return
        const latest = call.order.currentAssistant()
        if (!latest) return
        call.lastDraftId = latest.id
        call.lastDraftSyncedAt = Date.now()
        this.syncTurnToMain(call, latest)
      }, waitMs)
    }
  }

  private async flushPendingTurns(call: Call, keep: number) {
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
    this.clearDraftSyncTimer(call)
    call.lastDraftId = undefined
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
      call.userSpeaking ||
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

  private async openWebSocket(call: Call, supportsWork = false): Promise<void> {
    const { sessionId } = call.input
    call.abort.signal.throwIfAborted()
    const output = (call.output ??= new RealtimeAudioOutput())
    output.setMuted(this.snapshot.outputMuted)
    const capture = (call.capture ??= this.createCapture(call))
    const startup = createTimeoutAbort(call.abort.signal, 12_000)
    try {
      await awaitWithSignal(
        Promise.all([output.start(this.snapshot.outputDeviceId), capture.startWithStream(call.mic.stream)]),
        startup.signal
      )
    } finally {
      startup.dispose()
    }
    call.abort.signal.throwIfAborted()
    if (call.startupDisconnected) throw new VoiceDomainError('operation_failed')
    call.link = {
      replaceMicrophone: (stream) => capture.replaceInput(stream),
      sendText: (text) => voiceService.writeRealtimeText({ sessionId, text }),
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
      supportsWork,
      inputAnalyser: capture.analyser,
      outputAnalyser: output.analyser,
      error: undefined
    })
    logger.info('Realtime voice connected', { transport: 'ws', supportsWork })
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
      this.snapshot.outputDeviceId,
      call.abort.signal,
      (event) => this.receive(call, event),
      () => call.generation,
      () => this.recover(call)
    )
    call.abort.signal.throwIfAborted()
    this.publish({
      phase: 'listening',
      transport: 'webrtc',
      supportsWork: Boolean(setup.supportsWork),
      inputAnalyser: undefined,
      outputAnalyser: undefined,
      error: undefined
    })
    logger.info('Realtime voice connected', { transport: 'webrtc', supportsWork: Boolean(setup.supportsWork) })
    this.notifyReady(call)
    this.flushAnnouncement(call)
  }

  private notifyReady(call: Call): void {
    if (call.chimePlayed) return
    call.chimePlayed = true
    if (!this.snapshot.outputMuted) playReadyChime(this.snapshot.outputDeviceId)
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
        if (event.phase === 'thinking' || event.phase === 'speaking') call.userSpeaking = false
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
        this.publish({ phase: event.phase, ...(this.snapshot.error && { error: undefined }) })
        this.flushAnnouncement(call)
        break
      case 'speech_started':
        call.userSpeaking = true
        if (this.snapshot.error) this.publish({ error: undefined })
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
        call.order.reserve(event.itemId)
        break
      case 'user_transcript':
        this.publish({ userTranscript: event.text, ...(this.snapshot.error && { error: undefined }) })
        if (event.final) this.commitUser(event.itemId)
        else call.order.reserve(event.itemId)
        break
      case 'assistant_transcript': {
        this.publish({
          assistantTranscript: event.final ? '' : event.fullText,
          ...(this.snapshot.error && { error: undefined })
        })
        const finalTurn = call.order.updateAssistant(event)
        if (finalTurn) {
          this.clearDraftSyncTimer(call)
          call.lastDraftId = undefined
          this.addTurn(finalTurn)
        } else {
          this.checkpointAssistantDraft(call, call.order.currentAssistant())
        }
        break
      }
      case 'work_update': {
        const workState = { status: event.status, ...(event.summary && { summary: event.summary }) }
        this.publish({ workState })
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
    call.userSpeaking = false
    call.generation = 0
    this.publish({
      phase: 'reconnecting',
      inputAnalyser: undefined,
      outputAnalyser: undefined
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
            const setup = await voiceService.startRealtime(
              {
                ...call.input,
                preferWebRtc: false,
                reconnect: true
              },
              call.abort.signal
            )
            if (call.abort.signal.aborted) {
              await voiceService
                .endRealtime({ sessionId: call.input.sessionId })
                .catch(() => voiceService.discardSession(call.input.sessionId).catch(() => undefined))
              return
            }
            await this.openWebSocket(call, Boolean(setup.supportsWork))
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
    this.clearDraftSyncTimer(call)
    this.call = undefined
    call.unsubscribe?.()
    call.abort.abort(new VoiceDomainError('aborted'))
    this.closeLink(call)
    call.mic.close()
    this.publish({
      inputAnalyser: undefined,
      outputAnalyser: undefined
    })
  }
}
