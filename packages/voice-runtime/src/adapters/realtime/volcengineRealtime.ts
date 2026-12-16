import { getVoiceVendor } from '../../catalog/vendors'
import { VoiceRuntimeError } from '../../contracts/errors'
import type {
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
  VoiceTransportDeps,
  WebSocketLike,
  WebSocketMessageEventLike
} from '../../contracts/sessions'
import type { VoiceCredential } from '../../contracts/vendors'
import { buildHeaders, normalizeBaseUrl } from '../../internal/http'
import { createUuid } from '../../internal/uuid'
import {
  decodeVolcFrame,
  decodeVolcFrameAsync,
  decodeVolcJsonPayload,
  encodeVolcFrame,
  encodeVolcJsonFrame,
  VolcCompression,
  VolcMessageFlags,
  VolcMessageType,
  VolcSerialization
} from '../internal/volcengineProtocol'
import {
  normalizeWsBinaryData,
  canSendAudio,
  openWebSocket,
  resolveWebSocketFactory,
  toWebSocketUrl
} from '../internal/wsHelper'

export const VolcRealtimeEvent = {
  START_CONNECTION: 1,
  FINISH_CONNECTION: 2,
  CONNECTION_STARTED: 50,
  CONNECTION_FAILED: 51,
  CONNECTION_FINISHED: 52,
  START_SESSION: 100,
  FINISH_SESSION: 102,
  SESSION_STARTED: 150,
  SESSION_FINISHED: 152,
  SESSION_FAILED: 153,
  TASK_REQUEST: 200,
  CHAT_TEXT_QUERY: 501,
  TTS_SENTENCE_START: 350,
  TTS_SENTENCE_END: 351,
  TTS_RESPONSE: 352,
  TTS_ENDED: 359,
  ASR_INFO: 450,
  ASR_RESPONSE: 451,
  ASR_ENDED: 459,
  CHAT_RESPONSE: 550,
  CHAT_ENDED: 559,
  DIALOG_COMMON_ERROR: 599
} as const

export interface VolcengineRealtimeSessionOptions {
  readonly credential: VoiceCredential
  readonly model?: string
  readonly voiceId?: string
  readonly instructions?: string
  readonly botName?: string
}

function resolveVolcengineRealtimeModel(model?: string): string {
  const trimmed = model?.trim()
  if (!trimmed || trimmed === 'doubao-realtime') return '1.2.1.1'
  return trimmed
}

interface VolcDialoguePayload {
  readonly content?: string
  readonly text?: string
  readonly results?: readonly { readonly text?: string; readonly is_interim?: boolean }[]
  readonly error?: string
  readonly message?: string
  readonly status_code?: number
}

export function createVolcengineRealtimeSession(
  options: VolcengineRealtimeSessionOptions,
  deps?: VoiceTransportDeps
): RealtimeVoiceSession {
  const vendor = getVoiceVendor('volcengine')
  const appId = options.credential.appId?.trim()
  const accessToken = options.credential.accessToken?.trim() || options.credential.apiKey?.trim()
  if (!accessToken) {
    throw new VoiceRuntimeError('invalid-config', 'Volcengine Realtime requires apiKey or appId and accessToken.', {
      vendorId: 'volcengine'
    })
  }

  const baseUrl = normalizeBaseUrl(options.credential.baseUrl, vendor.defaultBaseUrl, 'volcengine')
  const wsUrl = `${toWebSocketUrl(baseUrl)}/api/v3/realtime/dialogue`
  const resourceId = options.credential.resourceId?.trim() || 'volc.speech.dialog'
  const wsFactory = resolveWebSocketFactory(deps?.createWebSocket)

  const listeners = new Set<(event: RealtimeVoiceEvent) => void>()
  let ws: WebSocketLike | null = null
  let sessionId = ''
  let closed = false
  let ready = false
  let assistantText = ''
  let pendingHandshake: {
    resolve: () => void
    reject: (error: unknown) => void
  } | null = null

  const emit = (event: RealtimeVoiceEvent) => {
    for (const listener of listeners) listener(event)
  }

  const settleHandshake = (error?: unknown) => {
    const handshake = pendingHandshake
    if (!handshake) return
    pendingHandshake = null
    if (error !== undefined) handshake.reject(error)
    else handshake.resolve()
  }

  const teardownSocket = (socket: WebSocketLike | null, code?: number, reason?: string) => {
    if (!socket) return
    socket.removeEventListener('message', handleMessage)
    socket.removeEventListener('error', handleError)
    socket.removeEventListener('close', handleClose)
    try {
      socket.close(code, reason)
    } catch {
      // Ignore close error.
    }
  }

  const sendStartSession = (socket: WebSocketLike) => {
    socket.send(
      encodeVolcJsonFrame({
        messageType: VolcMessageType.FULL_CLIENT_REQUEST,
        flags: VolcMessageFlags.WITH_EVENT,
        event: VolcRealtimeEvent.START_SESSION,
        sessionId,
        json: {
          asr: {
            extra: { end_smooth_window_ms: 1500 }
          },
          tts: {
            speaker: options.voiceId ?? 'zh_female_vv_jupiter_bigtts',
            audio_config: {
              channel: 1,
              format: 'pcm_s16le',
              sample_rate: 24000
            }
          },
          dialog: {
            bot_name: options.botName ?? 'Cherry',
            ...(options.instructions ? { system_role: options.instructions } : {}),
            extra: {
              model: resolveVolcengineRealtimeModel(options.model),
              input_mod: 'keep_alive'
            }
          }
        }
      })
    )
  }

  let pendingDecode: Promise<void> | null = null

  const dispatchDecodedError = (cause: unknown) => {
    const error =
      cause instanceof VoiceRuntimeError
        ? cause
        : new VoiceRuntimeError('protocol', 'Invalid Volcengine Realtime frame.', { vendorId: 'volcengine', cause })
    settleHandshake(error)
    emit({ type: 'error', error })
  }

  const handleMessage = (event: WebSocketMessageEventLike) => {
    const bytes = normalizeWsBinaryData(event.data)
    if (!bytes) return
    const compression = bytes.byteLength >= 4 ? bytes[2]! & 0x0f : VolcCompression.NONE
    if (!pendingDecode && compression === VolcCompression.NONE) {
      try {
        handleFrame(decodeVolcFrame(bytes))
      } catch (cause) {
        dispatchDecodedError(cause)
      }
      return
    }
    const previous = pendingDecode ?? Promise.resolve()
    const current = previous.then(async () => {
      if (closed) return
      try {
        handleFrame(await decodeVolcFrameAsync(bytes))
      } catch (cause) {
        dispatchDecodedError(cause)
      }
    })
    pendingDecode = current
    void current.finally(() => {
      if (pendingDecode === current) pendingDecode = null
    })
  }

  const handleFrame = (frame: ReturnType<typeof decodeVolcFrame>) => {
    if (frame.messageType === VolcMessageType.ERROR_RESPONSE) {
      const message = new TextDecoder().decode(frame.payload)
      const error = new VoiceRuntimeError(
        'protocol',
        message || `Volcengine Realtime error ${frame.errorCode ?? ''}`.trim(),
        { vendorId: 'volcengine', statusCode: frame.errorCode }
      )
      settleHandshake(error)
      emit({
        type: 'error',
        error
      })
      return
    }

    if (frame.event === VolcRealtimeEvent.CONNECTION_STARTED && ws) {
      sendStartSession(ws)
      return
    }
    if (frame.event === VolcRealtimeEvent.SESSION_STARTED) {
      ready = true
      settleHandshake()
      emit({ type: 'phase', phase: 'listening' })
      return
    }
    if (frame.event === VolcRealtimeEvent.CONNECTION_FAILED || frame.event === VolcRealtimeEvent.SESSION_FAILED) {
      const payload = frame.payload.byteLength ? decodeVolcJsonPayload<VolcDialoguePayload>(frame.payload) : {}
      const error = new VoiceRuntimeError('protocol', payload.error || 'Volcengine Realtime session failed.', {
        vendorId: 'volcengine'
      })
      settleHandshake(error)
      emit({
        type: 'error',
        error
      })
      emit({ type: 'phase', phase: 'error' })
      return
    }

    if (frame.event === VolcRealtimeEvent.DIALOG_COMMON_ERROR) {
      const payload = frame.payload.byteLength ? decodeVolcJsonPayload<VolcDialoguePayload>(frame.payload) : {}
      const error = new VoiceRuntimeError(
        'protocol',
        payload.message || payload.error || 'Volcengine Realtime dialog error.',
        {
          vendorId: 'volcengine',
          ...(payload.status_code !== undefined && { statusCode: payload.status_code })
        }
      )
      settleHandshake(error)
      emit({ type: 'error', error })
      return
    }

    if (frame.event === VolcRealtimeEvent.ASR_INFO) {
      assistantText = ''
      emit({ type: 'barge_in', stage: 'confirmed' })
      emit({ type: 'phase', phase: 'listening' })
      return
    }

    if (frame.event === VolcRealtimeEvent.ASR_RESPONSE && frame.payload.byteLength > 0) {
      const payload = decodeVolcJsonPayload<VolcDialoguePayload>(frame.payload)
      const result = payload.results?.[0]
      if (result?.text) {
        emit({
          type: 'user_transcript',
          text: result.text,
          final: !result.is_interim
        })
      }
      return
    }

    if (frame.event === VolcRealtimeEvent.ASR_ENDED) {
      emit({ type: 'phase', phase: 'thinking' })
      return
    }

    if (frame.event === VolcRealtimeEvent.CHAT_RESPONSE && frame.payload.byteLength > 0) {
      const payload = decodeVolcJsonPayload<VolcDialoguePayload>(frame.payload)
      const delta = payload.content ?? ''
      if (delta) {
        assistantText += delta
        emit({
          type: 'assistant_transcript',
          delta,
          fullText: assistantText,
          final: false
        })
      }
      return
    }

    if (frame.event === VolcRealtimeEvent.CHAT_ENDED) {
      if (assistantText) {
        emit({
          type: 'assistant_transcript',
          delta: '',
          fullText: assistantText,
          final: true
        })
      }
      assistantText = ''
      return
    }

    if (frame.event === VolcRealtimeEvent.TTS_RESPONSE && frame.payload.byteLength > 0) {
      emit({ type: 'phase', phase: 'speaking' })
      emit({
        type: 'audio',
        chunk: {
          data: frame.payload,
          encoding: 'pcm16',
          sampleRate: 24000,
          pcmFormat: { sampleRate: 24000, channels: 1, bitDepth: 16 }
        }
      })
      return
    }

    if (frame.event === VolcRealtimeEvent.TTS_ENDED) {
      emit({ type: 'turn_complete' })
      emit({ type: 'phase', phase: 'listening' })
    }
  }

  const handleError = (event: unknown) => {
    if (closed) return
    const error = new VoiceRuntimeError('network', 'Volcengine Realtime socket error.', {
      vendorId: 'volcengine',
      cause: event
    })
    settleHandshake(error)
    emit({
      type: 'error',
      error
    })
    emit({ type: 'phase', phase: 'error' })
  }

  const handleClose = () => {
    if (closed) return
    closed = true
    ready = false
    settleHandshake(
      new VoiceRuntimeError('network', 'Volcengine Realtime closed before session started.', {
        vendorId: 'volcengine'
      })
    )
    emit({ type: 'phase', phase: 'closed' })
  }

  return {
    async connect(signal?: AbortSignal) {
      closed = false
      ready = false
      assistantText = ''
      sessionId = createUuid()
      emit({ type: 'phase', phase: 'connecting' })
      const authHeaders: Record<string, string> = appId
        ? {
            'X-Api-App-ID': appId,
            'X-Api-Access-Key': accessToken
          }
        : {
            'X-Api-Key': accessToken
          }
      const socket = wsFactory(wsUrl, {
        headers: buildHeaders(
          {
            ...authHeaders,
            'X-Api-Resource-Id': resourceId,
            'X-Api-App-Key': 'PlgvMymc7f3tQnJ6',
            'X-Api-Connect-Id': createUuid()
          },
          options.credential.headers
        )
      })
      socket.binaryType = 'arraybuffer'
      ws = socket
      try {
        await openWebSocket(socket, 'volcengine', signal)
      } catch (error) {
        ws = null
        emit({ type: 'phase', phase: 'error' })
        throw error
      }
      socket.addEventListener('message', handleMessage)
      socket.addEventListener('error', handleError)
      socket.addEventListener('close', handleClose)

      const handshake = new Promise<void>((resolve, reject) => {
        pendingHandshake = { resolve, reject }
      })
      const onAbort = () => {
        settleHandshake(
          new VoiceRuntimeError('aborted', 'Volcengine Realtime setup aborted.', {
            vendorId: 'volcengine',
            cause: signal?.reason
          })
        )
      }
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })

      try {
        socket.send(
          encodeVolcJsonFrame({
            messageType: VolcMessageType.FULL_CLIENT_REQUEST,
            flags: VolcMessageFlags.WITH_EVENT,
            event: VolcRealtimeEvent.START_CONNECTION,
            json: {}
          })
        )
        await handshake
      } catch (error) {
        closed = true
        ready = false
        ws = null
        teardownSocket(socket, 1000, 'setup failed')
        if (!(error instanceof VoiceRuntimeError && error.code === 'aborted')) {
          emit({ type: 'phase', phase: 'error' })
        }
        throw error
      } finally {
        pendingHandshake = null
        signal?.removeEventListener('abort', onAbort)
      }
    },
    sendAudio(pcm16: Uint8Array) {
      if (!ws || !ready || !canSendAudio(ws) || pcm16.byteLength === 0) return
      ws.send(
        encodeVolcFrame({
          messageType: VolcMessageType.AUDIO_ONLY_REQUEST,
          flags: VolcMessageFlags.WITH_EVENT,
          serialization: VolcSerialization.RAW,
          compression: VolcCompression.NONE,
          event: VolcRealtimeEvent.TASK_REQUEST,
          sessionId,
          payload: pcm16
        })
      )
    },
    sendText(text: string) {
      const trimmed = text.trim()
      if (!ws || closed || !ready || !trimmed) return
      ws.send(
        encodeVolcJsonFrame({
          messageType: VolcMessageType.FULL_CLIENT_REQUEST,
          flags: VolcMessageFlags.WITH_EVENT,
          event: VolcRealtimeEvent.CHAT_TEXT_QUERY,
          sessionId,
          json: { content: trimmed }
        })
      )
      emit({ type: 'phase', phase: 'thinking' })
    },
    interrupt() {
      assistantText = ''
      emit({ type: 'barge_in', stage: 'confirmed' })
      emit({ type: 'phase', phase: 'interrupted' })
    },
    async close() {
      closed = true
      ready = false
      settleHandshake(
        new VoiceRuntimeError('aborted', 'Volcengine Realtime session closed.', {
          vendorId: 'volcengine'
        })
      )
      const socket = ws
      ws = null
      if (socket) {
        try {
          if (socket.readyState === 1) {
            socket.send(
              encodeVolcJsonFrame({
                messageType: VolcMessageType.FULL_CLIENT_REQUEST,
                flags: VolcMessageFlags.WITH_EVENT,
                event: VolcRealtimeEvent.FINISH_SESSION,
                sessionId,
                json: {}
              })
            )
            socket.send(
              encodeVolcJsonFrame({
                messageType: VolcMessageType.FULL_CLIENT_REQUEST,
                flags: VolcMessageFlags.WITH_EVENT,
                event: VolcRealtimeEvent.FINISH_CONNECTION,
                json: {}
              })
            )
          }
        } catch {
          // Best-effort teardown frames.
        }
        teardownSocket(socket, 1000, 'closed')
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
