import { createOpenAiRealtimeProtocolDriver } from '@cherrystudio/voice-runtime/adapters'
import {
  parseRealtimeWorkToolCall,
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

import { microphoneErrorReason } from './microphoneDevices'
import { PcmCapture } from './PcmCapture'
import { encodePcm16, RealtimeAudioOutput, stopMediaStream } from './realtimeAudio'
import { toVoiceDomainError, VoiceDomainError, voiceService } from './VoiceService'

type StartInput = InputFor<'ai.voice.realtime.start'>
type RtcSetup = Extract<OutputFor<'ai.voice.realtime.start'>, { transport: 'webrtc' }>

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
  interrupt(): void | Promise<void>
}

type Call = {
  input: StartInput
  abort: AbortController
  admitted: boolean
  mic?: MediaStream
  capture?: PcmCapture
  output?: RealtimeAudioOutput
  link?: Link
  notifyAgentUpdate?: (note: string) => void
  disconnect?: () => void
  unsubscribe?: () => void
  recovering: boolean
  startupDisconnected?: boolean
  generation: number
  order: RealtimeTurnOrder
  waitingForBargeIn: boolean
  lastAssistantId?: string
  syncedTurnIds: Set<string>
  pendingTurnSyncs: Set<Promise<void>>
}

function sanitizeTurnForIpc(turn: VoiceRealtimeTurn): VoiceRealtimeTurn | null {
  const trimmed = turn.text.trim()
  if (!trimmed) return null
  const text =
    trimmed.length > REALTIME_TURN_MAX_TEXT_LENGTH ? `${trimmed.slice(0, REALTIME_TURN_MAX_TEXT_LENGTH - 1)}…` : trimmed
  return { ...turn, text }
}

const initialSnapshot: RealtimeVoiceSnapshot = {
  phase: 'idle',
  supportsWork: false,
  muted: false,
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

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): RealtimeVoiceSnapshot => this.snapshot

  async start({ microphoneDeviceId, outputDeviceId, ...input }: RealtimeVoiceOptions): Promise<void> {
    if (this.call || this.ending) throw new VoiceDomainError('busy')
    const sessionId = crypto.randomUUID()
    const call: Call = {
      input: { ...input, sessionId },
      abort: new AbortController(),
      admitted: false,
      recovering: false,
      generation: 0,
      order: new RealtimeTurnOrder(),
      waitingForBargeIn: false,
      syncedTurnIds: new Set(),
      pendingTurnSyncs: new Set()
    }
    this.call = call
    this.snapshot = initialSnapshot
    this.publish({ phase: 'connecting', outputDeviceId: outputDeviceId ?? null })
    call.unsubscribe = voiceService.subscribeRealtime((payload) => {
      if (payload.sessionId === sessionId && this.call === call) this.receive(call, payload.event)
    })
    try {
      call.abort.signal.throwIfAborted()
      const setup = await voiceService.startRealtime(call.input)
      call.abort.signal.throwIfAborted()
      call.admitted = true
      const { stream, track } = await this.openMicrophone(microphoneDeviceId)
      if (call.abort.signal.aborted) {
        stopMediaStream(stream)
        throw new VoiceDomainError('aborted')
      }
      this.setMicrophone(call, stream, track)

      if (setup.transport === 'webrtc') {
        try {
          await this.openWebRtc(call, track, setup)
          return
        } catch {
          this.closeLink(call)
          call.abort.signal.throwIfAborted()
          call.generation = 0
          this.publish({ phase: 'reconnecting' })
          const fallback = await voiceService.startRealtime({
            ...call.input,
            preferWebRtc: false,
            reconnect: true
          })
          await this.openWebSocket(call, Boolean(fallback.supportsWork))
          return
        }
      }
      await this.openWebSocket(call, Boolean(setup.supportsWork))
    } catch (error) {
      const failure = toVoiceDomainError(error)
      if (this.call === call) {
        this.release(call)
        this.publish({ phase: 'error', error: failure.reason })
        await voiceService.discardSession(sessionId).catch(() => undefined)
      }
      throw failure
    }
  }

  end(): Promise<OutputFor<'ai.voice.realtime.end'>> {
    if (this.ending) return this.ending
    const call = this.call
    if (!call) return Promise.resolve({})
    this.commitDraft('user')
    this.commitDraft('assistant')
    const { sessionId } = call.input
    const snapshotTurns = [...this.snapshot.turns]
    const ending = call.admitted
      ? (async () => {
          await Promise.allSettled([...call.pendingTurnSyncs])
          const unsynced = snapshotTurns
            .filter((turn) => !call.syncedTurnIds.has(turn.id))
            .map(sanitizeTurnForIpc)
            .filter((turn): turn is VoiceRealtimeTurn => turn !== null)
          while (unsynced.length > REALTIME_END_MAX_TURNS) {
            const turn = unsynced.shift()!
            await voiceService.recordRealtimeTurn({ sessionId, turn }).catch(() => undefined)
          }
          return await voiceService.endRealtime({
            sessionId,
            ...(unsynced.length ? { turns: unsynced } : {})
          })
        })()
      : voiceService.discardSession(sessionId).then(() => ({}))
    this.ending = ending.finally(() => {
      this.ending = undefined
    })
    this.release(call)
    this.publish({ phase: 'closed' })
    return this.ending
  }

  setMuted(muted: boolean): void {
    this.call?.mic?.getAudioTracks().forEach((track) => {
      track.enabled = !muted
    })
    this.publish({ muted })
  }

  async setOutputDevice(deviceId: string | null): Promise<void> {
    await this.call?.output?.setSink(deviceId)
    this.publish({ outputDeviceId: deviceId })
  }

  async setMicrophoneDevice(deviceId: string | null): Promise<void> {
    const call = this.call
    const link = call?.link
    if (!call || !link) throw new VoiceDomainError('busy')
    const { stream, track } = await this.openMicrophone(deviceId)
    try {
      if (call.link !== link) throw new VoiceDomainError('aborted')
      track.enabled = !this.snapshot.muted
      await link.replaceMicrophone(stream, track)
      if (call.link !== link) throw new VoiceDomainError('aborted')
      this.setMicrophone(call, stream, track)
    } catch (error) {
      stopMediaStream(stream)
      throw error
    }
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
      this.commitDraft('user')
      this.addTurn('user', task)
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
    const safeTurn = sanitizeTurnForIpc(turn)
    if (!safeTurn) return
    const sync = voiceService
      .recordRealtimeTurn({ sessionId: call.input.sessionId, turn: safeTurn })
      .then(() => {
        call.syncedTurnIds.add(safeTurn.id)
      })
      .catch(() => undefined)
      .finally(() => {
        call.pendingTurnSyncs.delete(sync)
      })
    call.pendingTurnSyncs.add(sync)
  }

  private addTurn(role: VoiceRealtimeTurn['role'], text: string, interrupted = false, itemId?: string): void {
    if (!text.trim() || !this.call) return
    const turn = this.call.order.create(role, text, interrupted, itemId)
    if (role === 'assistant') this.call.lastAssistantId = turn.id
    const turns = [...this.snapshot.turns]
    upsertRealtimeTurn(turns, turn)
    this.publish({ turns })
    this.syncTurnToMain(this.call, turn)
  }

  private commitDraft(role: VoiceRealtimeTurn['role'], interrupted = false, itemId?: string): void {
    const key = role === 'user' ? 'userTranscript' : 'assistantTranscript'
    const text = this.snapshot[key]
    if (!text) return
    this.addTurn(role, text, interrupted, itemId)
    this.publish({ [key]: '' })
  }

  private async openMicrophone(deviceId?: string | null) {
    const stream = await navigator.mediaDevices
      .getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          ...(deviceId && { deviceId: { exact: deviceId } })
        },
        video: false
      })
      .catch((error: unknown) => {
        throw new VoiceDomainError(microphoneErrorReason(error))
      })
    const track = stream.getAudioTracks()[0]
    if (!track || track.readyState === 'ended') {
      stopMediaStream(stream)
      throw new VoiceDomainError('microphone_unavailable')
    }
    return { stream, track }
  }

  private setMicrophone(call: Call, stream: MediaStream, track: MediaStreamTrack) {
    stopMediaStream(call.mic)
    call.mic = stream
    track.enabled = !this.snapshot.muted
    track.addEventListener(
      'ended',
      () => {
        if (call.mic === stream) this.fail(call, 'microphone_unavailable')
      },
      { signal: call.abort.signal }
    )
  }

  private async openWebSocket(call: Call, supportsWork = false): Promise<void> {
    const { sessionId } = call.input
    call.abort.signal.throwIfAborted()
    const output = new RealtimeAudioOutput()
    call.output = output
    const capture = new PcmCapture(
      async ({ samples }) => {
        if (call.link && !this.snapshot.muted) {
          await voiceService.writeRealtimeAudio({ sessionId, pcm16: encodePcm16(samples) })
        }
      },
      () => this.fail(call, 'recording_failed'),
      () => undefined
    )
    call.capture = capture
    await Promise.all([output.start(this.snapshot.outputDeviceId), capture.startWithStream(call.mic!)])
    call.abort.signal.throwIfAborted()
    if (call.startupDisconnected) throw new VoiceDomainError('operation_failed')
    call.link = {
      replaceMicrophone: (stream) => capture.replaceInput(stream),
      sendText: (text) => voiceService.writeRealtimeText({ sessionId, text }),
      interrupt: async () => {
        const audioEndMs = output.playedMs()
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
  }

  private async openWebRtc(call: Call, track: MediaStreamTrack, setup: RtcSetup): Promise<void> {
    const peer = new RTCPeerConnection()
    const link = new AbortController()
    const { signal } = link
    call.disconnect = () => {
      link.abort()
      peer.close()
    }
    const channel = peer.createDataChannel('oai-events')
    const driver = createOpenAiRealtimeProtocolDriver(
      {},
      (payload) => {
        if (channel.readyState === 'open') channel.send(JSON.stringify(payload))
      },
      'webrtc'
    )
    const output = new RealtimeAudioOutput(document.createElement('audio'))
    call.output = output
    const inputAnalyser = output.analyseInput(call.mic!)
    const sender = peer.addTrack(track, call.mic!)
    peer.addEventListener('track', (event) => output.attachRemoteTrack(event.track), { signal })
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
          void voiceService
            .controlRealtimeWork({
              sessionId: call.input.sessionId,
              ...parsed.command
            })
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
          if (event.stage === 'confirmed') this.receive(call, { type: 'barge_in', generation: call.generation + 1 })
          break
        case 'audio':
          break
        case 'error':
          this.receive(call, { type: 'error', reason: 'operation_failed' })
          break
        default:
          this.receive(call, event)
      }
    })
    signal.addEventListener('abort', unsubscribe, { once: true })
    const negotiation = AbortSignal.any([signal, AbortSignal.timeout(12_000)])
    const ready = Promise.withResolvers<void>()
    const failed = () => {
      if (call.link) this.recover(call)
      else ready.reject(new VoiceDomainError('operation_failed'))
    }
    const check = () => {
      if (peer.connectionState === 'connected' && channel.readyState === 'open') ready.resolve()
      if (['failed', 'disconnected', 'closed'].includes(peer.connectionState)) failed()
    }
    peer.addEventListener('connectionstatechange', check, { signal })
    channel.addEventListener('open', check, { signal })
    channel.addEventListener('close', failed, { signal })
    channel.addEventListener('error', failed, { signal })
    const abortReady = () => ready.reject(negotiation.reason)
    negotiation.addEventListener('abort', abortReady, { once: true })
    try {
      await Promise.all([
        ready.promise,
        (async () => {
          await output.start(this.snapshot.outputDeviceId)
          const offer = await peer.createOffer()
          await peer.setLocalDescription(offer)
          const response = await fetch(setup.callsUrl, {
            method: 'POST',
            headers: { Authorization: `Bearer ${setup.clientSecret}`, 'Content-Type': 'application/sdp' },
            body: offer.sdp,
            redirect: 'error',
            signal: negotiation
          })
          if (!response.ok) throw new VoiceDomainError('operation_failed')
          await peer.setRemoteDescription({ type: 'answer', sdp: await response.text() })
          check()
        })()
      ])
    } finally {
      negotiation.removeEventListener('abort', abortReady)
    }
    negotiation.throwIfAborted()
    call.link = {
      replaceMicrophone: async (stream, track) => {
        await sender.replaceTrack(track)
        if (!signal.aborted) output.analyseInput(stream)
      },
      sendText: (text) => driver.sendText(text),
      interrupt: () => driver.interrupt()
    }
    call.notifyAgentUpdate = (note: string) => driver.sendText(note)
    this.publish({
      phase: 'listening',
      transport: 'webrtc',
      supportsWork: Boolean(setup.supportsWork),
      inputAnalyser,
      outputAnalyser: output.analyser,
      error: undefined
    })
  }

  private receive(call: Call, event: VoiceRealtimeEvent): void {
    switch (event.type) {
      case 'closed':
        this.commitDraft('user')
        this.commitDraft('assistant', true)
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
          call.output.onDrained = defer ? () => this.publish({ phase: 'listening' }) : undefined
          if (defer) break
        }
        this.publish({ phase: event.phase })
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
        if (!wasManual && event.truncateItemId) {
          void voiceService
            .interruptRealtime({
              sessionId: call.input.sessionId,
              audioEndMs: call.output?.playedMs() ?? 0,
              truncateItemId: event.truncateItemId
            })
            .catch(() => undefined)
        }
        call.output?.flush()
        if (this.snapshot.assistantTranscript) this.commitDraft('assistant', true)
        else if (this.snapshot.phase === 'speaking' && call.lastAssistantId) {
          let updated: VoiceRealtimeTurn | undefined
          this.publish({
            turns: this.snapshot.turns.map((turn) => {
              if (turn.id !== call.lastAssistantId) return turn
              updated = { ...turn, interrupted: true }
              return updated
            })
          })
          if (updated) {
            call.syncedTurnIds.delete(updated.id)
            this.syncTurnToMain(call, updated)
          }
        }
        this.publish({ phase: 'interrupted' })
        break
      }
      case 'turn_complete':
        this.commitDraft('assistant')
        call.output?.completeTurn()
        break
      case 'input_committed':
        call.order.reserve(event.itemId)
        break
      case 'user_transcript':
        this.publish({ userTranscript: event.text })
        if (event.final) this.commitDraft('user', false, event.itemId)
        break
      case 'assistant_transcript':
        this.publish({ assistantTranscript: event.fullText })
        if (event.final) this.commitDraft('assistant')
        break
      case 'work_update':
        this.publish({
          workState: {
            status: event.status,
            ...(event.summary && { summary: event.summary })
          }
        })
        if (this.snapshot.transport === 'webrtc' && event.announce && this.snapshot.phase === 'listening') {
          call.notifyAgentUpdate?.(
            `[Background agent update: ${event.status}]${event.summary ? ` ${event.summary}` : ''}`
          )
        }
        break
    }
  }

  private recover(call: Call): void {
    if (this.call !== call || !call.link || call.recovering) return
    call.recovering = true
    this.commitDraft('user')
    this.commitDraft('assistant', true)
    this.closeLink(call)
    call.waitingForBargeIn = false
    call.generation = 0
    this.publish({
      phase: 'reconnecting',
      inputAnalyser: undefined,
      outputAnalyser: undefined
    })
    void (async () => {
      try {
        for (const delay of [0, 500, 1500]) {
          if (delay) await new Promise<void>((resolve) => setTimeout(resolve, delay))
          if (call.abort.signal.aborted) return
          try {
            call.startupDisconnected = false
            const setup = await voiceService.startRealtime({
              ...call.input,
              preferWebRtc: false,
              reconnect: true
            })
            await this.openWebSocket(call, Boolean(setup.supportsWork))
            return
          } catch {
            this.closeLink(call)
          }
        }
        this.fail(call, 'operation_failed')
      } finally {
        call.recovering = false
      }
    })()
  }

  private fail(call: Call, reason: VoiceErrorReason): void {
    if (this.call !== call) return
    void this.end().catch(() => undefined)
    this.publish({ phase: 'error', error: reason })
  }

  private closeLink(call: Call): void {
    call.disconnect?.()
    call.disconnect = undefined
    call.notifyAgentUpdate = undefined
    call.link = undefined
    call.output?.close()
    call.output = undefined
    void call.capture?.cancel().catch(() => undefined)
    call.capture = undefined
  }

  private release(call: Call): void {
    this.call = undefined
    call.unsubscribe?.()
    call.abort.abort()
    this.closeLink(call)
    stopMediaStream(call.mic)
    this.publish({
      inputAnalyser: undefined,
      outputAnalyser: undefined
    })
  }
}
