import { getRealtimeCapabilities, getVoiceVendor } from '../../catalog/vendors'
import { VoiceRuntimeError } from '../../contracts/errors'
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
import { buildHeaders, normalizeBaseUrl, requireApiKey } from '../../internal/http'
import { createUuid } from '../../internal/uuid'
import { canSendAudio, openWebSocket, resolveWebSocketFactory, toWebSocketUrl } from '../internal/wsHelper'

export interface GeminiLiveSessionOptions {
  readonly credential: VoiceCredential
  readonly model?: string
  readonly voiceId?: string
  readonly language?: string
  readonly instructions?: string
  readonly tools?: readonly RealtimeToolDefinition[]
  readonly resumeHandle?: string
  readonly onResumeHandle?: (handle: string | undefined) => void
}

interface GeminiLivePart {
  readonly text?: string
  readonly inlineData?: { readonly mimeType?: string; readonly data?: string }
}

interface GeminiLiveServerMessage {
  readonly toolCallCancellation?: { readonly ids: readonly string[] }
  readonly sessionResumptionUpdate?: { readonly resumable?: boolean; readonly newHandle?: string }
  readonly goAway?: { readonly timeLeft?: string }
  readonly setupComplete?: Record<string, unknown>
  readonly serverContent?: {
    readonly modelTurn?: { readonly parts?: readonly GeminiLivePart[] }
    readonly inputTranscription?: { readonly text?: string; readonly finished?: boolean }
    readonly outputTranscription?: { readonly text?: string; readonly finished?: boolean }
    readonly interrupted?: boolean
    readonly turnComplete?: boolean
  }
  readonly toolCall?: {
    readonly functionCalls?: readonly {
      readonly id?: string
      readonly name?: string
      readonly args?: Record<string, unknown>
    }[]
  }
  readonly error?: { readonly message?: string; readonly code?: number }
}

export function createGeminiLiveSession(
  options: GeminiLiveSessionOptions,
  deps?: VoiceTransportDeps
): RealtimeVoiceSession {
  const vendor = getVoiceVendor('gemini')
  const apiKey = requireApiKey(options.credential, 'gemini')
  const rawBase = normalizeBaseUrl(options.credential.baseUrl, vendor.defaultBaseUrl, 'gemini').replace(
    /\/v1(?:beta)?$/,
    ''
  )
  const wsUrl = `${toWebSocketUrl(rawBase)}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`
  const wsFactory = resolveWebSocketFactory(deps?.createWebSocket)

  const modelName = options.model ?? 'gemini-3.8-live'
  const normalizedModel = modelName.startsWith('models/') ? modelName : `models/${modelName}`
  const language = options.language?.trim()
  const supportsLanguage = getRealtimeCapabilities('gemini', modelName)?.supportsLanguage ?? false

  const listeners = new Set<(event: RealtimeVoiceEvent) => void>()
  let ws: WebSocketLike | null = null
  let closed = false
  let ready = false
  let outputTranscript = ''
  let pendingHandshake: {
    resolve: () => void
    reject: (error: unknown) => void
  } | null = null
  let inputTranscript = ''
  let inputExplicitlyOpen = false
  let inputStartedDuringAssistantTurn = false
  let assistantTurnStarted = false
  let outputFinal = false
  const pendingToolNames = new Map<string, string>()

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

  const handleMessage = (event: WebSocketMessageEventLike) => {
    let rawText: string
    if (typeof event.data === 'string') {
      rawText = event.data
    } else if (event.data instanceof ArrayBuffer) {
      rawText = new TextDecoder().decode(new Uint8Array(event.data))
    } else {
      rawText = new TextDecoder().decode(event.data)
    }

    let message: GeminiLiveServerMessage
    try {
      message = JSON.parse(rawText) as GeminiLiveServerMessage
    } catch {
      return
    }

    if (!message || typeof message !== 'object') return
    if (message.error) {
      const error = new VoiceRuntimeError('protocol', message.error.message || 'Gemini Live server error.', {
        vendorId: 'gemini',
        statusCode: message.error.code
      })
      settleHandshake(error)
      emit({
        type: 'error',
        error
      })
      return
    }

    if (message.sessionResumptionUpdate) {
      const { resumable, newHandle } = message.sessionResumptionUpdate
      options.onResumeHandle?.(resumable ? newHandle : undefined)
    }
    if (message.goAway) {
      emit({
        type: 'error',
        error: new VoiceRuntimeError('network', 'Gemini Live is closing the connection.', { vendorId: 'gemini' })
      })
      return
    }

    if (message.setupComplete) {
      ready = true
      settleHandshake()
      emit({ type: 'phase', phase: 'listening' })
    }

    const content = message.serverContent
    if (content) {
      if (content.interrupted) {
        outputTranscript = ''
        outputFinal = false
        emit({ type: 'barge_in', stage: 'confirmed' })
        emit({ type: 'phase', phase: 'interrupted' })
      }
      const modelParts = content.interrupted ? [] : (content.modelTurn?.parts ?? [])
      if (modelParts.length > 0 || (!content.interrupted && content.outputTranscription)) {
        assistantTurnStarted = true
      }
      if (content.inputTranscription) {
        const final = Boolean(content.inputTranscription.finished)
        // Only treat input that begins after assistant output starts as an overlapping next user turn;
        // late trailing fragments of a pre-assistant utterance still belong to the completing turn.
        if (assistantTurnStarted && !final && !inputTranscript.trim()) {
          inputStartedDuringAssistantTurn = true
        }
        inputTranscript += content.inputTranscription.text ?? ''
        inputExplicitlyOpen = content.inputTranscription.finished === false
        if (inputTranscript.trim()) emit({ type: 'user_transcript', text: inputTranscript, final })
        if (final) {
          inputTranscript = ''
          inputExplicitlyOpen = false
          inputStartedDuringAssistantTurn = false
        }
      }
      for (const part of modelParts) {
        if (part.inlineData?.data && part.inlineData.mimeType?.startsWith('audio/pcm')) {
          let data: Uint8Array
          try {
            data = decodeBase64(part.inlineData.data)
          } catch (cause) {
            emit({
              type: 'error',
              error: new VoiceRuntimeError('protocol', 'Invalid base64 audio payload from Gemini Live.', {
                vendorId: 'gemini',
                cause
              })
            })
            continue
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
        }
      }
      if (!content.interrupted && content.outputTranscription) {
        assistantTurnStarted = true
        const delta = content.outputTranscription.text ?? ''
        outputTranscript += delta
        outputFinal = Boolean(content.outputTranscription.finished)
        if (outputTranscript.trim()) {
          emit({ type: 'assistant_transcript', delta, fullText: outputTranscript, final: outputFinal })
        }
      }
      if (content.turnComplete) {
        // Gemini delivers inputTranscription asynchronously; avoid splitting an active or overlapping user turn.
        if (
          inputTranscript.trim() &&
          !inputExplicitlyOpen &&
          !inputStartedDuringAssistantTurn &&
          assistantTurnStarted
        ) {
          emit({ type: 'user_transcript', text: inputTranscript, final: true })
          inputTranscript = ''
        }
        inputStartedDuringAssistantTurn = false
        assistantTurnStarted = false
        if (outputTranscript.trim() && !outputFinal) {
          emit({
            type: 'assistant_transcript',
            delta: '',
            fullText: outputTranscript,
            final: true
          })
        }
        outputTranscript = ''
        outputFinal = false
        emit({ type: 'turn_complete' })
        emit({ type: 'phase', phase: 'listening' })
      }
    }

    for (const id of message.toolCallCancellation?.ids ?? []) pendingToolNames.delete(id)
    for (const call of message.toolCall?.functionCalls ?? []) {
      const callId = call.id || createUuid()
      if (!call.name) continue
      pendingToolNames.set(callId, call.name)
      emit({
        type: 'tool_call',
        call: {
          callId,
          name: call.name,
          argumentsJson: JSON.stringify(call.args ?? {})
        }
      })
    }
  }

  const handleError = (event: unknown) => {
    if (closed) return
    const error = new VoiceRuntimeError('network', 'Gemini Live socket error.', {
      vendorId: 'gemini',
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
    if (inputTranscript.trim()) {
      emit({ type: 'user_transcript', text: inputTranscript, final: true })
      inputTranscript = ''
    }
    inputExplicitlyOpen = false
    inputStartedDuringAssistantTurn = false
    assistantTurnStarted = false
    settleHandshake(
      new VoiceRuntimeError('network', 'Gemini Live closed before setup completed.', {
        vendorId: 'gemini'
      })
    )
    emit({ type: 'phase', phase: 'closed' })
  }

  return {
    async connect(signal?: AbortSignal) {
      closed = false
      ready = false
      inputTranscript = ''
      inputExplicitlyOpen = false
      inputStartedDuringAssistantTurn = false
      assistantTurnStarted = false
      outputTranscript = ''
      outputFinal = false
      pendingToolNames.clear()
      emit({ type: 'phase', phase: 'connecting' })
      const socket = wsFactory(wsUrl, {
        headers: buildHeaders({ 'x-goog-api-key': apiKey }, options.credential.headers)
      })
      ws = socket
      try {
        await openWebSocket(socket, 'gemini', signal)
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
          new VoiceRuntimeError('aborted', 'Gemini Live setup aborted.', {
            vendorId: 'gemini',
            cause: signal?.reason
          })
        )
      }
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })

      try {
        socket.send(
          JSON.stringify({
            setup: {
              model: normalizedModel,
              sessionResumption: { handle: options.resumeHandle },
              generationConfig: {
                responseModalities: ['AUDIO'],
                speechConfig: {
                  ...(supportsLanguage && language && language.toLowerCase() !== 'auto' && { languageCode: language }),
                  voiceConfig: {
                    prebuiltVoiceConfig: {
                      voiceName: options.voiceId ?? 'Aoede'
                    }
                  }
                }
              },
              inputAudioTranscription: {},
              outputAudioTranscription: {},
              ...(options.instructions ? { systemInstruction: { parts: [{ text: options.instructions }] } } : {}),
              ...(options.tools?.length
                ? {
                    tools: [
                      {
                        functionDeclarations: options.tools.map((tool) => ({
                          name: tool.name,
                          description: tool.description,
                          parametersJsonSchema: tool.parameters,
                          ...(normalizedModel.startsWith('models/gemini-2.5-') ? { behavior: 'NON_BLOCKING' } : {})
                        }))
                      }
                    ]
                  }
                : {})
            }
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
        JSON.stringify({
          realtimeInput: {
            audio: {
              mimeType: 'audio/pcm;rate=16000',
              data: encodeBase64(pcm16)
            }
          }
        })
      )
    },
    endAudioStream() {
      if (ready) ws?.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }))
    },
    sendText(text: string) {
      const trimmed = text.trim()
      if (!ws || closed || !ready || !trimmed) return
      ws.send(JSON.stringify({ realtimeInput: { text: trimmed } }))
      emit({ type: 'phase', phase: 'thinking' })
    },
    interrupt() {
      outputTranscript = ''
      emit({ type: 'barge_in', stage: 'confirmed' })
      emit({ type: 'phase', phase: 'interrupted' })
    },
    submitToolResult(callId: string, output: string) {
      if (!ws || closed) return
      const name = pendingToolNames.get(callId)
      if (!name) return
      pendingToolNames.delete(callId)
      let parsedResponse: Record<string, unknown>
      try {
        const value: unknown = JSON.parse(output)
        parsedResponse =
          typeof value === 'object' && value !== null && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : { result: value }
      } catch {
        parsedResponse = { result: output }
      }
      ws.send(
        JSON.stringify({
          toolResponse: {
            functionResponses: [
              {
                id: callId,
                name,
                response: parsedResponse
              }
            ]
          }
        })
      )
    },
    async close() {
      closed = true
      ready = false
      if (inputTranscript.trim()) {
        emit({ type: 'user_transcript', text: inputTranscript, final: true })
        inputTranscript = ''
      }
      inputExplicitlyOpen = false
      inputStartedDuringAssistantTurn = false
      assistantTurnStarted = false
      settleHandshake(
        new VoiceRuntimeError('aborted', 'Gemini Live session closed.', {
          vendorId: 'gemini'
        })
      )
      const socket = ws
      ws = null
      teardownSocket(socket, 1000, 'closed')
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
