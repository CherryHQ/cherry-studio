import WebSocket from 'ws'
import * as z from 'zod'

import {
  createGeminiLiveSession,
  createOpenAiRealtimeSession,
  createOpenAiRealtimeSessionConfig,
  createVolcengineRealtimeSession
} from '@cherrystudio/voice-runtime/adapters'
import { getVoiceVendor } from '@cherrystudio/voice-runtime/catalog'
import type {
  RealtimeToolCall,
  VoiceVendorId,
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
  VoiceTransportDeps,
  WebSocketLike
} from '@cherrystudio/voice-runtime/contracts'
import { loggerService } from '@logger'
import {
  isBenignRealtimeProtocolError,
  parseRealtimeWorkToolCall,
  type RealtimeWorkCommand,
  supportsCloudRealtime,
  type VoiceRealtimeEvent,
  type VoiceRealtimeTurn
} from '@shared/ai/voice'
import type { InputFor, OutputFor, WindowId } from '@shared/ipc/types'

import { customFetch } from '../utils/customFetch'
import { mapCloudError, resolveCloudModel, resolveCredential } from './cloudAdapters'
import { createRealtimeAgentBridge, REALTIME_WORK_TOOLS } from './realtimeAgentBridge'
import {
  createRealtimeTranscript,
  formatVoiceModelContext,
  persistRealtimeArchive,
  type RealtimeArchive
} from './realtimeTranscript'
import { checkAbort, VoiceRuntimeError } from './VoiceRuntimeError'

const logger = loggerService.withContext('realtimeSession')
type StartInput = InputFor<'ai.voice.realtime.start'>
type WorkInput = InputFor<'ai.voice.realtime.work'>
type WorkOutput = OutputFor<'ai.voice.realtime.work'>
type EndOutput = OutputFor<'ai.voice.realtime.end'>

const SOCKET_FACTORIES = {
  openai: createOpenAiRealtimeSession,
  gemini: createGeminiLiveSession,
  volcengine: createVolcengineRealtimeSession,
  minimax: undefined,
  elevenlabs: undefined,
  'openai-compatible': undefined
} satisfies Record<VoiceVendorId, typeof createOpenAiRealtimeSession | undefined>

const clientSecretResponse = z.object({ value: z.string().min(1) })
const transport: VoiceTransportDeps = {
  createWebSocket(url, options) {
    const socket = new WebSocket(url, options?.protocols, { headers: options?.headers, maxPayload: 4 * 1024 * 1024 })
    // ws can emit a native error after the protocol listeners have been removed during close.
    socket.on('error', () => undefined)
    return socket as unknown as WebSocketLike
  }
}

function createOpenAiInputResampler() {
  let previous: number | undefined
  let phase = 0
  return (bytes: Uint8Array) => {
    const input = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const output = new Uint8Array(Math.ceil(bytes.length * 0.75) * 2)
    const view = new DataView(output.buffer)
    let written = 0
    for (let offset = 0; offset < bytes.length; offset += 2) {
      const sample = input.getInt16(offset, true)
      if (previous === undefined) {
        previous = sample
        continue
      }
      while (phase < 3) {
        view.setInt16(written, Math.round(previous + ((sample - previous) * phase) / 3), true)
        written += 2
        phase += 2
      }
      phase -= 3
      previous = sample
    }
    return output.subarray(0, written)
  }
}

function decodePcm16(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return Float32Array.from(
    { length: Math.floor(bytes.length / 2) },
    (_, index) => view.getInt16(index * 2, true) / 32768
  )
}

export function createRealtimeSession(
  input: StartInput,
  emit: (event: VoiceRealtimeEvent) => void,
  interactionWindowId?: WindowId
) {
  let target = resolveCloudModel(input.modelId)
  let resumeHandle: string | undefined
  let previousBaseUrl: string | undefined
  if (!supportsCloudRealtime(target.model, target.vendorId)) throw new VoiceRuntimeError('unsupported')
  const transcript = createRealtimeTranscript((turn) => {
    if (!bridge || connectedAt === undefined) return
    try {
      bridge.recordVoiceTurn(turn, target.model.id, target.model.name)
    } catch (error) {
      logger.warn('Failed to persist realtime voice turn', { sessionId: bridge.binding.sessionId, error })
    }
  })
  const startedAt = Date.now()
  let connectedAt: number | undefined
  let archive: RealtimeArchive | undefined
  let persisted = false
  let generation = 0
  let closed = false
  let connecting = false
  let connection: AbortController | undefined
  let adapter: RealtimeVoiceSession | undefined
  let unsubscribe: (() => void) | undefined
  let resample = createOpenAiInputResampler()
  let awaitingTurnEnd = false
  let responding = false

  const bridge = createRealtimeAgentBridge(
    input,
    emit,
    (text) => {
      if (!adapter) throw new VoiceRuntimeError('aborted')
      adapter.sendText(text, 'system')
    },
    interactionWindowId,
    (acknowledgment) => transcript.flushBeforeWork(acknowledgment)
  )

  async function work(command: WorkInput | RealtimeWorkCommand): Promise<WorkOutput> {
    return bridge ? bridge.work(command) : { ok: false, status: 'error', error: 'Agent session not attached.' }
  }

  async function runSocketToolCall(socket: RealtimeVoiceSession, call: RealtimeToolCall) {
    const parsed = parseRealtimeWorkToolCall(call.name, call.argumentsJson)
    const result = parsed.ok ? await work(parsed.command) : { ok: false, status: 'error', error: parsed.error }
    if (socket === adapter) socket.submitToolResult?.(call.callId, JSON.stringify(result))
  }

  function recordStartMarker(transport: 'ws' | 'webrtc') {
    transcript.setTransport(transport)
    if (connectedAt !== undefined || !bridge) return
    connectedAt = Date.now()
    try {
      bridge.recordStartMarker(connectedAt)
    } catch (error) {
      logger.warn('Failed to persist realtime voice start marker', { sessionId: bridge.binding.sessionId, error })
    }
  }

  function finalize(turns?: readonly VoiceRealtimeTurn[]) {
    if (!bridge || connectedAt === undefined) return
    return (archive ??= (() => {
      const archived = transcript.archive(connectedAt, turns)
      return {
        ...bridge.binding,
        callId: input.sessionId,
        requestId: `cherry.voice:${input.sessionId}`,
        modelId: target.model.id,
        modelName: target.model.name,
        turns: archived.turns,
        voiceSession: archived.voiceSession
      }
    })())
  }

  async function persist(turns?: readonly VoiceRealtimeTurn[]): Promise<EndOutput> {
    const record = finalize(turns)
    if (!record || persisted) return {}
    const result = await persistRealtimeArchive(record)
    persisted = !result.persistFailed
    return result
  }

  async function disconnect() {
    connection?.abort()
    connection = undefined
    unsubscribe?.()
    unsubscribe = undefined
    const previous = adapter
    adapter = undefined
    await previous?.close()
  }

  function receive(socket: RealtimeVoiceSession, event: RealtimeVoiceEvent) {
    switch (event.type) {
      case 'audio':
        if (awaitingTurnEnd || event.chunk.encoding !== 'pcm16' || !event.chunk.sampleRate) return
        emit({
          type: 'audio',
          generation,
          sampleRate: event.chunk.sampleRate,
          samples: decodePcm16(event.chunk.data)
        })
        return
      case 'barge_in':
        if (event.stage === 'confirmed') {
          transcript.finishAssistant(true, event.responseId ?? event.itemId)
          responding = false
          emit({
            type: 'barge_in',
            generation: ++generation,
            ...(event.responseId && { responseId: event.responseId }),
            ...(event.itemId && { itemId: event.itemId }),
            ...(event.truncateItemId && { truncateItemId: event.truncateItemId })
          })
        }
        return
      case 'tool_call':
        if (!getVoiceVendor(target.vendorId).realtimeCapabilities?.supportsTools) return
        void runSocketToolCall(socket, event.call).catch((error) =>
          logger.warn('Failed to return voice tool output', { error })
        )
        return
      case 'turn_complete':
        transcript.finishAssistant(false, event.responseId ?? event.itemId)
        awaitingTurnEnd = false
        responding = false
        break
      case 'input_committed':
        transcript.reserve(event.itemId)
        break
      case 'user_transcript':
        transcript.user(event)
        break
      case 'phase':
        if (event.phase === 'closed' || event.phase === 'error') return
        if (awaitingTurnEnd && event.phase === 'speaking') return
        if (event.phase === 'speaking' || event.phase === 'thinking') responding = true
        break
      case 'error':
        logger.warn('Realtime session protocol error', {
          vendorId: target.vendorId,
          model: target.apiModelId,
          code: event.error.code,
          message: event.error.message
        })
        if (event.error.code === 'protocol' && isBenignRealtimeProtocolError(event.error.message)) return
        emit({ type: 'error', reason: mapCloudError(event.error).reason })
        return
      case 'assistant_transcript':
        if (awaitingTurnEnd) return
        transcript.assistant(event)
        break
    }
    emit(event)
  }

  async function connect(preferWebRtc?: boolean): Promise<OutputFor<'ai.voice.realtime.start'>> {
    if (closed) throw new VoiceRuntimeError('aborted')
    if (connecting) throw new VoiceRuntimeError('busy')
    connecting = true
    const { sessionId } = input
    const identity = { sessionId, ...(bridge && { supportsWork: true }) }
    try {
      await disconnect()
      if (closed) throw new VoiceRuntimeError('aborted')
      const controller = new AbortController()
      connection = controller
      // Resolve the endpoint, headers, model and key in one synchronous provider read on each attempt.
      const next = resolveCloudModel(input.modelId)
      const { vendorId, apiModelId } = next
      if (!supportsCloudRealtime(next.model, vendorId)) throw new VoiceRuntimeError('unsupported')
      const capabilities = getVoiceVendor(vendorId).realtimeCapabilities
      const createSocket = SOCKET_FACTORIES[vendorId]
      if (!createSocket || !capabilities?.transports.includes('ws')) throw new VoiceRuntimeError('unsupported')
      const credential = resolveCredential(next)
      if (target.apiModelId !== apiModelId || target.vendorId !== vendorId || previousBaseUrl !== credential.baseUrl)
        resumeHandle = undefined
      target = next
      previousBaseUrl = credential.baseUrl
      const previousTurns = transcript.reconnect()
      await bridge?.prepareContext(controller.signal)
      checkAbort(controller.signal)
      const history = resumeHandle ? [] : previousTurns
      const instructions = bridge?.instructions(capabilities.supportsTools) ?? input.instructions
      const options = {
        model: apiModelId,
        voiceId: input.voice,
        language: capabilities.supportsLanguage ? input.language : undefined,
        vadEagerness: capabilities.supportsVadEagerness ? input.vadEagerness : undefined,
        noiseReduction: capabilities.supportsNoiseReduction ? input.noiseReduction : undefined,
        instructions: history.length
          ? [instructions, formatVoiceModelContext(history, Date.now() - startedAt, target.model.name)]
              .filter(Boolean)
              .join('\n\n')
          : instructions,
        ...(bridge && capabilities.supportsTools && { tools: REALTIME_WORK_TOOLS })
      }
      if (vendorId === 'openai' && capabilities.transports.includes('webrtc') && preferWebRtc !== false) {
        try {
          const baseUrl = credential.baseUrl
          const headers = new Headers(credential.headers)
          headers.set('Authorization', `Bearer ${credential.apiKey}`)
          headers.set('Content-Type', 'application/json')
          const response = await customFetch(`${baseUrl}/realtime/client_secrets`, {
            method: 'POST',
            headers,
            redirect: 'error',
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
            body: JSON.stringify({ session: { ...createOpenAiRealtimeSessionConfig(options), model: apiModelId } })
          })
          if (!response.ok) {
            await response.body?.cancel()
            throw new VoiceRuntimeError('operation_failed')
          }
          const { value } = clientSecretResponse.parse(await response.json())
          checkAbort(controller.signal)
          if (value === credential.apiKey) throw new VoiceRuntimeError('operation_failed')
          recordStartMarker('webrtc')
          return {
            ...identity,
            transport: 'webrtc',
            clientSecret: value,
            callsUrl: `${baseUrl}/realtime/calls`
          }
        } catch (error) {
          checkAbort(controller.signal)
          logger.warn('OpenAI WebRTC client_secrets failed, falling back to WebSocket', {
            reason: (error instanceof Error ? error.message : String(error)).replace(
              /Bearer\s+\S+|([?&](?:key|token)=)[^&\s]+/gi,
              '$1[REDACTED]'
            )
          })
        }
      }

      const config = {
        ...options,
        credential,
        ...(vendorId === 'volcengine' && bridge?.botName && { botName: bridge.botName }),
        ...(vendorId === 'gemini' && {
          resumeHandle,
          onResumeHandle: (handle: string | undefined) => {
            resumeHandle = handle
          }
        })
      }
      const socket = createSocket(config, transport)
      adapter = socket
      resample = createOpenAiInputResampler()
      awaitingTurnEnd = false
      responding = false
      const ready = Promise.withResolvers<void>()
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
      const abortReady = () => ready.reject(signal.reason)
      signal.addEventListener('abort', abortReady, { once: true })
      let established = false
      unsubscribe = socket.subscribe((event) => {
        if (controller.signal.aborted) return
        if (!established) {
          if (event.type === 'error') ready.reject(event.error)
          if (event.type === 'phase' && event.phase === 'closed')
            ready.reject(new VoiceRuntimeError('operation_failed'))
          if (event.type === 'phase' && event.phase === 'listening') {
            established = true
            ready.resolve()
          }
          return
        }
        if (
          (event.type === 'phase' && (event.phase === 'closed' || event.phase === 'error')) ||
          (event.type === 'error' && event.error.code === 'network')
        ) {
          logger.warn('Realtime WebSocket dropped after connect', {
            vendorId: target.vendorId,
            model: target.apiModelId,
            eventType: event.type,
            ...(event.type === 'phase' && { phase: event.phase }),
            ...(event.type === 'error' && { code: event.error.code, message: event.error.message })
          })
          void disconnect().catch(() => undefined)
          emit({ type: 'error', reason: 'operation_failed', recoverable: true })
          return
        }
        receive(socket, event)
      })
      try {
        await Promise.all([socket.connect(signal), ready.promise])
        checkAbort(signal)
      } finally {
        signal.removeEventListener('abort', abortReady)
      }
      recordStartMarker('ws')
      return { ...identity, transport: 'ws' }
    } catch (error) {
      resumeHandle = undefined
      await disconnect()
      if (closed) throw new VoiceRuntimeError('aborted')
      logger.warn('Realtime session connect failed', {
        vendorId: target.vendorId,
        model: target.apiModelId,
        reason: (error instanceof Error ? error.message : String(error)).replace(
          /Bearer\s+\S+|([?&](?:key|token)=)[^&\s]+/gi,
          '$1[REDACTED]'
        )
      })
      if (error instanceof Error && error.name === 'TimeoutError') throw new VoiceRuntimeError('timeout')
      throw mapCloudError(error)
    } finally {
      connecting = false
    }
  }

  return {
    connect,
    sendAudio(pcm16?: Uint8Array) {
      if (!pcm16) return adapter?.endAudioStream?.()
      adapter?.sendAudio(target.vendorId === 'openai' ? resample(pcm16) : pcm16)
    },
    sendText(text: string) {
      if (!adapter) throw new VoiceRuntimeError('aborted')
      adapter.sendText(text)
      transcript.text(text)
    },
    interrupt(audioEndMs?: number, truncateItemId?: string) {
      if (truncateItemId) {
        adapter?.truncate?.(truncateItemId, audioEndMs ?? 0)
        return
      }
      if (target.vendorId !== 'openai' && responding) awaitingTurnEnd = true
      adapter?.interrupt(audioEndMs)
    },
    work,
    recordTurn: transcript.recordTurn,
    get archive() {
      return archive
    },
    persist,
    async close() {
      if (closed) return
      closed = true
      bridge?.close()
      const closing = disconnect()
      emit({ type: 'closed' })
      await closing
    }
  }
}

export type RealtimeSession = ReturnType<typeof createRealtimeSession>
