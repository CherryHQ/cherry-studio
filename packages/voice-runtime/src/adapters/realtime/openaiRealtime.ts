import { getVoiceVendor } from '../../catalog/vendors'
import { isAbortError, mapHttpStatusToVoiceErrorCode, VoiceRuntimeError } from '../../contracts/errors'
import type {
  RealtimeToolDefinition,
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
  VoiceTransportDeps,
  WebSocketLike,
  WebSocketMessageEventLike
} from '../../contracts/sessions'
import type { VoiceCredential } from '../../contracts/vendors'
import { decodeBase64, encodeBase64 } from '../../internal/base64'
import { buildHeaders, readErrorNote, requireApiKey, resolveFetch, normalizeBaseUrl } from '../../internal/http'
import { canSendAudio, openWebSocket, resolveWebSocketFactory, toWebSocketUrl } from '../internal/wsHelper'

export interface OpenAiRealtimeSessionOptions {
  readonly credential: VoiceCredential
  readonly model?: string
  readonly voiceId?: string
  readonly language?: string
  readonly vadEagerness?: 'low' | 'auto' | 'high'
  readonly noiseReduction?: 'near_field' | 'far_field'
  readonly instructions?: string
  readonly tools?: readonly RealtimeToolDefinition[]
}

interface OpenAiRealtimeServerEvent {
  readonly type?: string
  readonly delta?: string
  readonly transcript?: string
  readonly item_id?: string
  readonly response_id?: string
  readonly response?: {
    readonly id?: string
    readonly status?: string
    readonly status_details?: {
      readonly error?: { readonly message?: string; readonly code?: string }
    }
    readonly output?: readonly {
      readonly type: string
      readonly status?: string
      readonly call_id?: string
      readonly name?: string
      readonly arguments?: string
    }[]
  }
  readonly item?: { readonly id?: string; readonly role?: string }
  readonly error?: { readonly message?: string; readonly code?: string }
}

const OPENAI_PCM_FORMAT = { type: 'audio/pcm', rate: 24000 } as const

export interface OpenAiRealtimeProtocolDriver {
  sendSessionUpdate(): void
  sendAudio(pcm16: Uint8Array): void
  sendText(text: string, role?: 'user' | 'system'): void
  interrupt(audioEndMs?: number): void
  truncate(itemId: string, audioEndMs: number): void
  submitToolResult(callId: string, output: string): void
  handleServerMessage(rawJson: string): void
  subscribe(listener: (event: RealtimeVoiceEvent) => void): () => void
}

type SessionConfigOptions = Omit<OpenAiRealtimeSessionOptions, 'credential' | 'model'>

export function createOpenAiRealtimeSessionConfig(options: SessionConfigOptions) {
  const language = options.language?.trim().toLowerCase().split('-')[0]
  return {
    type: 'realtime',
    output_modalities: ['audio'],
    audio: {
      input: {
        format: OPENAI_PCM_FORMAT,
        transcription: {
          model: 'gpt-4o-mini-transcribe',
          ...(language && /^[a-z]{2}$/.test(language) && { language })
        },
        noise_reduction: { type: options.noiseReduction ?? 'near_field' },
        turn_detection: { type: 'semantic_vad', eagerness: options.vadEagerness ?? 'auto' }
      },
      output: {
        format: OPENAI_PCM_FORMAT,
        voice: options.voiceId ?? 'marin'
      }
    },
    ...(options.instructions ? { instructions: options.instructions } : {}),
    ...(options.tools?.length
      ? {
          tools: options.tools.map((tool) => ({
            type: 'function',
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters
          }))
        }
      : {})
  }
}

/**
 * Shared JSON protocol driver for OpenAI Realtime usable over either a WebRTC DataChannel
 * or a WebSocket connection.
 */
export function createOpenAiRealtimeProtocolDriver(
  options: SessionConfigOptions,
  sendJson: (payload: unknown) => void,
  transport: 'ws' | 'webrtc' = 'ws'
): OpenAiRealtimeProtocolDriver {
  const listeners = new Set<(event: RealtimeVoiceEvent) => void>()
  let responseId: string | undefined
  let truncatableItemId: string | undefined
  let assistantTranscript = ''
  let responseActive = false
  let speechPending = false
  const pendingCalls = new Set<string>()
  const pendingItems: unknown[] = []
  let interrupted = false
  let playing = false
  let playingResponseId: string | undefined

  const emit = (event: RealtimeVoiceEvent) => {
    for (const listener of listeners) listener(event)
  }

  function assistantIds() {
    return { responseId, itemId: truncatableItemId }
  }

  function confirmInterrupt(manual: boolean) {
    const active = responseActive || playing
    if (!manual && (!active || interrupted)) return
    if (active) interrupted = true
    const interruptedResponseId = responseId ?? playingResponseId
    playing = false
    playingResponseId = undefined
    emit({
      type: 'barge_in',
      stage: 'confirmed',
      ...(interruptedResponseId && { responseId: interruptedResponseId }),
      ...(responseActive && truncatableItemId && { itemId: truncatableItemId }),
      ...(!manual && transport === 'ws' && truncatableItemId && { truncateItemId: truncatableItemId })
    })
  }

  const idle = () => !responseActive && !speechPending && !playing && !pendingCalls.size

  // Reserve the response before sending so rapid inputs cannot race response.created.
  function flushInputs() {
    if (!idle() || !pendingItems.length) return
    responseActive = true
    for (const item of pendingItems.splice(0)) sendJson({ type: 'conversation.item.create', item })
    sendJson({ type: 'response.create' })
    emit({ type: 'phase', phase: 'thinking' })
  }

  function truncate(itemId: string, audioEndMs: number) {
    if (transport !== 'ws' || itemId !== truncatableItemId) return
    truncatableItemId = undefined
    sendJson({
      type: 'conversation.item.truncate',
      item_id: itemId,
      content_index: 0,
      audio_end_ms: Math.max(0, Math.round(audioEndMs))
    })
  }

  return {
    sendSessionUpdate() {
      sendJson({
        type: 'session.update',
        session: createOpenAiRealtimeSessionConfig(options)
      })
    },
    sendAudio(pcm16: Uint8Array) {
      if (pcm16.byteLength === 0) return
      sendJson({
        type: 'input_audio_buffer.append',
        audio: encodeBase64(pcm16)
      })
    },
    sendText(text: string, role = 'user') {
      const trimmed = text.trim()
      if (!trimmed) return
      pendingItems.push({ type: 'message', role, content: [{ type: 'input_text', text: trimmed }] })
      flushInputs()
    },
    truncate,
    interrupt(audioEndMs) {
      if (!interrupted && (responseActive || playing)) {
        if (responseActive) sendJson({ type: 'response.cancel' })
        if (transport === 'webrtc') sendJson({ type: 'output_audio_buffer.clear' })
      }
      // Even an idle manual request needs an acknowledgement to release the host's audio gate.
      confirmInterrupt(true)
      if (truncatableItemId && (responseActive || audioEndMs !== undefined))
        truncate(truncatableItemId, audioEndMs ?? 0)
      emit({ type: 'phase', phase: responseActive ? 'interrupted' : 'listening' })
      flushInputs()
    },
    submitToolResult(callId: string, output: string) {
      if (!pendingCalls.delete(callId)) return
      pendingItems.push({ type: 'function_call_output', call_id: callId, output })
      flushInputs()
    },
    handleServerMessage(rawJson: string) {
      let event: OpenAiRealtimeServerEvent
      try {
        event = JSON.parse(rawJson) as OpenAiRealtimeServerEvent
      } catch {
        return
      }

      if (typeof event?.type !== 'string') return
      if (event.response_id && event.type.startsWith('response.')) {
        if (!responseActive || (responseId && event.response_id !== responseId)) return
        responseId ??= event.response_id
      }
      switch (event.type) {
        case 'session.created':
          if (transport === 'ws') break
          emit({ type: 'phase', phase: 'listening' })
          break
        case 'session.updated':
          if (idle()) emit({ type: 'phase', phase: 'listening' })
          break
        case 'input_audio_buffer.speech_started':
          speechPending = true
          confirmInterrupt(false)
          // A socket host alone knows whether PCM is still playing after response.done.
          emit({
            type: 'speech_started',
            ...(transport === 'ws' && !responseActive && truncatableItemId && { truncateItemId: truncatableItemId })
          })
          emit({ type: 'phase', phase: 'listening' })
          break
        case 'input_audio_buffer.committed':
          if (event.item_id) emit({ type: 'input_committed', itemId: event.item_id })
          break
        case 'input_audio_buffer.speech_stopped':
          emit({ type: 'phase', phase: 'thinking' })
          break
        case 'response.created':
          responseActive = true
          responseId = event.response?.id
          speechPending = false
          interrupted = false
          assistantTranscript = ''
          truncatableItemId = undefined
          emit({ type: 'phase', phase: 'thinking' })
          break
        case 'response.output_item.added':
          if (!interrupted && event.item?.role === 'assistant') {
            truncatableItemId = event.item.id
          }
          break
        case 'response.audio.delta':
        case 'response.output_audio.delta': {
          if (!event.delta || interrupted) break
          if (event.item_id) {
            truncatableItemId = event.item_id
          }
          let data: Uint8Array
          try {
            data = decodeBase64(event.delta)
          } catch (cause) {
            emit({
              type: 'error',
              error: new VoiceRuntimeError('protocol', 'Invalid base64 audio payload from OpenAI Realtime.', {
                vendorId: 'openai',
                cause
              })
            })
            break
          }
          emit({ type: 'phase', phase: 'speaking' })
          emit({
            type: 'audio',
            chunk: {
              data,
              encoding: 'pcm16',
              sampleRate: 24000,
              pcmFormat: { sampleRate: 24000, channels: 1, bitDepth: 16 }
            }
          })
          break
        }
        case 'response.audio_transcript.delta':
        case 'response.output_audio_transcript.delta':
          if (!interrupted && event.delta) {
            truncatableItemId ??= event.item_id
            assistantTranscript += event.delta
            if (!assistantTranscript.trim()) break
            emit({
              type: 'assistant_transcript',
              ...assistantIds(),
              delta: event.delta,
              fullText: assistantTranscript,
              final: false
            })
          }
          break
        case 'response.audio_transcript.done':
        case 'response.output_audio_transcript.done': {
          if (interrupted) break
          const finalText = (typeof event.transcript === 'string' ? event.transcript : assistantTranscript).trim()
          if (!finalText) break
          truncatableItemId ??= event.item_id
          assistantTranscript = finalText
          emit({
            type: 'assistant_transcript',
            ...assistantIds(),
            delta: '',
            fullText: finalText,
            final: true
          })
          break
        }
        case 'conversation.item.input_audio_transcription.completed':
          if (typeof event.transcript === 'string' && event.transcript.trim()) {
            emit({
              type: 'user_transcript',
              text: event.transcript.trim(),
              ...(event.item_id && { itemId: event.item_id }),
              final: true
            })
          }
          break
        case 'conversation.item.input_audio_transcription.failed':
          emit({
            type: 'error',
            error: new VoiceRuntimeError(
              'protocol',
              event.error?.message || 'OpenAI Realtime input audio transcription failed.',
              { vendorId: 'openai' }
            )
          })
          break
        case 'output_audio_buffer.started':
          if (transport === 'webrtc' && !interrupted) {
            playing = true
            playingResponseId = event.response_id ?? responseId
            emit({ type: 'phase', phase: 'speaking' })
          }
          break
        case 'output_audio_buffer.stopped':
        case 'output_audio_buffer.cleared':
          if (event.response_id && playingResponseId && event.response_id !== playingResponseId) break
          playing = false
          playingResponseId = undefined
          flushInputs()
          if (idle()) emit({ type: 'phase', phase: 'listening' })
          break
        case 'response.done': {
          if (responseId && event.response?.id && responseId !== event.response.id) break
          responseActive = false
          responseId ??= event.response?.id
          if (event.response?.status === 'failed') {
            emit({
              type: 'error',
              error: new VoiceRuntimeError(
                'protocol',
                event.response.status_details?.error?.message || 'OpenAI Realtime response failed.',
                { vendorId: 'openai' }
              )
            })
          }
          emit({ type: 'turn_complete', ...assistantIds() })
          responseId = undefined
          // Arguments also finish on cancellation. Only completed output authorizes side effects.
          const calls =
            !interrupted && event.response?.status === 'completed'
              ? (event.response.output ?? []).flatMap((item) =>
                  item.type === 'function_call' &&
                  (item.status === undefined || item.status === 'completed') &&
                  item.call_id &&
                  item.name &&
                  typeof item.arguments === 'string' &&
                  item.arguments.trim()
                    ? [{ callId: item.call_id, name: item.name, argumentsJson: item.arguments }]
                    : []
                )
              : []
          for (const call of calls) pendingCalls.add(call.callId)
          for (const call of calls) emit({ type: 'tool_call', call })
          flushInputs()
          if (idle()) emit({ type: 'phase', phase: 'listening' })
          break
        }
        case 'error':
          emit({
            type: 'error',
            error: new VoiceRuntimeError('protocol', event.error?.message || 'OpenAI Realtime server error.', {
              vendorId: 'openai'
            })
          })
          break
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}

/**
 * Exchanges an SDP offer for an SDP answer against OpenAI's WebRTC Realtime endpoint.
 */
export async function createOpenAiWebRtcOfferExchange(
  credential: VoiceCredential,
  model: string,
  sdpOffer: string,
  deps?: VoiceTransportDeps,
  signal?: AbortSignal
): Promise<string> {
  const vendor = getVoiceVendor('openai')
  const apiKey = requireApiKey(credential, 'openai')
  const baseUrl = normalizeBaseUrl(credential.baseUrl, vendor.defaultBaseUrl, 'openai')
  const fn = resolveFetch(deps?.fetch)
  if (signal?.aborted) {
    throw new VoiceRuntimeError('aborted', 'WebRTC offer exchange aborted.', {
      vendorId: 'openai'
    })
  }

  let response: Response
  try {
    const body = new FormData()
    body.append('sdp', sdpOffer)
    body.append('session', JSON.stringify({ type: 'realtime', model }))
    response = await fn(`${baseUrl}/realtime/calls`, {
      method: 'POST',
      headers: buildHeaders({ Authorization: `Bearer ${apiKey}` }, credential.headers),
      body,
      redirect: 'error',
      signal
    })
  } catch (error) {
    if (isAbortError(error) || signal?.aborted) {
      throw new VoiceRuntimeError('aborted', 'WebRTC offer exchange aborted.', {
        vendorId: 'openai',
        cause: error
      })
    }
    throw new VoiceRuntimeError('network', 'Failed to negotiate OpenAI Realtime WebRTC SDP.', {
      vendorId: 'openai',
      cause: error
    })
  }

  if (!response.ok) {
    const note = await readErrorNote(response)
    throw new VoiceRuntimeError(
      mapHttpStatusToVoiceErrorCode(response.status),
      note || `OpenAI Realtime WebRTC returned HTTP ${response.status}`,
      { statusCode: response.status, vendorId: 'openai' }
    )
  }

  return response.text()
}

export function createOpenAiRealtimeSession(
  options: OpenAiRealtimeSessionOptions,
  deps?: VoiceTransportDeps
): RealtimeVoiceSession {
  const vendor = getVoiceVendor('openai')
  const apiKey = requireApiKey(options.credential, 'openai')
  const baseUrl = normalizeBaseUrl(options.credential.baseUrl, vendor.defaultBaseUrl, 'openai')
  const model = options.model ?? 'gpt-realtime'
  const wsUrl = `${toWebSocketUrl(baseUrl)}/realtime?model=${encodeURIComponent(model)}`
  const wsFactory = resolveWebSocketFactory(deps?.createWebSocket)

  const listeners = new Set<(event: RealtimeVoiceEvent) => void>()
  let ws: WebSocketLike | null = null
  let closed = false

  const driver = createOpenAiRealtimeProtocolDriver(options, (payload) => {
    if (!ws || closed) return
    ws.send(JSON.stringify(payload))
  })

  const emit = (event: RealtimeVoiceEvent) => {
    for (const listener of listeners) listener(event)
  }

  driver.subscribe(emit)

  const handleMessage = (event: WebSocketMessageEventLike) => {
    if (typeof event.data === 'string') {
      driver.handleServerMessage(event.data)
    }
  }

  const handleError = (event: unknown) => {
    if (closed) return
    emit({
      type: 'error',
      error: new VoiceRuntimeError('network', 'OpenAI Realtime socket error.', {
        vendorId: 'openai',
        cause: event
      })
    })
    emit({ type: 'phase', phase: 'error' })
  }

  const handleClose = () => {
    if (closed) return
    closed = true
    emit({ type: 'phase', phase: 'closed' })
  }

  return {
    async connect(signal?: AbortSignal) {
      closed = false
      emit({ type: 'phase', phase: 'connecting' })
      const socket = wsFactory(wsUrl, {
        headers: buildHeaders({ Authorization: `Bearer ${apiKey}` }, options.credential.headers)
      })
      ws = socket
      try {
        await openWebSocket(socket, 'openai', signal)
      } catch (error) {
        ws = null
        emit({ type: 'phase', phase: 'error' })
        throw error
      }
      socket.addEventListener('message', handleMessage)
      socket.addEventListener('error', handleError)
      socket.addEventListener('close', handleClose)
      driver.sendSessionUpdate()
    },
    sendAudio(pcm16: Uint8Array) {
      if (ws && canSendAudio(ws)) driver.sendAudio(pcm16)
    },
    sendText: driver.sendText,
    truncate: driver.truncate,
    interrupt(audioEndMs) {
      driver.interrupt(audioEndMs)
    },
    submitToolResult(callId: string, output: string) {
      driver.submitToolResult(callId, output)
    },
    async close() {
      closed = true
      const socket = ws
      ws = null
      if (socket) {
        socket.removeEventListener('message', handleMessage)
        socket.removeEventListener('error', handleError)
        socket.removeEventListener('close', handleClose)
        try {
          socket.close(1000, 'closed')
        } catch {
          // Ignore close error.
        }
      }
      emit({ type: 'phase', phase: 'closed' })
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}
