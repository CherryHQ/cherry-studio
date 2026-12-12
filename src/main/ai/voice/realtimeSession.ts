import WebSocket from 'ws'
import * as z from 'zod'

import { application } from '@application'
import {
  createGeminiLiveSession,
  createOpenAiRealtimeSession,
  createOpenAiRealtimeSessionConfig,
  createVolcengineRealtimeSession
} from '@cherrystudio/voice-runtime/adapters'
import type {
  RealtimeToolCall,
  RealtimeToolDefinition,
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
  VoiceTransportDeps,
  WebSocketLike
} from '@cherrystudio/voice-runtime/contracts'
import { loggerService } from '@logger'
import { agentService } from '@main/data/services/AgentService'
import { agentSessionMessageService } from '@main/data/services/AgentSessionMessageService'
import { agentSessionService } from '@main/data/services/AgentSessionService'
import { t } from '@main/i18n'
import { extractAgentSessionId, isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import {
  parseRealtimeWorkToolCall,
  RealtimeTurnOrder,
  upsertRealtimeTurn,
  supportsCloudRealtime,
  type VoiceRealtimeEvent,
  type VoiceRealtimeTurn
} from '@shared/ai/voice'
import type { InputFor, OutputFor, WindowId } from '@shared/ipc/types'

import { customFetch } from '../utils/customFetch'
import { mapCloudError, resolveCloudModel, resolveCredential } from './cloudAdapters'
import { checkAbort, VoiceRuntimeError } from './VoiceRuntimeError'

const logger = loggerService.withContext('realtimeSession')
type StartInput = InputFor<'ai.voice.realtime.start'>
type WorkInput = InputFor<'ai.voice.realtime.work'>
type WorkOutput = OutputFor<'ai.voice.realtime.work'>
type EndOutput = OutputFor<'ai.voice.realtime.end'>

const MAX_MODEL_CONTEXT_BODY_CHARS = 16_000
const MAX_RECONNECT_TURNS = 24

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function formatDuration(durationMs: number): string {
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${totalSeconds}s`
}

function formatTranscriptMarkdown(turns: readonly VoiceRealtimeTurn[], durationMs: number): string {
  const summary = escapeHtml(t('voice.realtime.transcript_summary', { duration: formatDuration(durationMs) }))
  const userLabel = escapeHtml(t('voice.realtime.speaker_user'))
  const assistantLabel = escapeHtml(t('voice.realtime.speaker_assistant'))
  const interruptedSuffix = escapeHtml(t('voice.realtime.interrupted_suffix'))
  const lines = turns.map((turn) => {
    const speaker = turn.role === 'user' ? userLabel : assistantLabel
    const suffix = turn.interrupted ? interruptedSuffix : ''
    return `- **${speaker}**${suffix}: ${escapeHtml(turn.text.trim())}`
  })
  return `<details>\n<summary>${summary}</summary>\n\n${lines.join('\n')}\n\n</details>`
}

function formatModelContext(turns: readonly VoiceRealtimeTurn[], durationMs: number, modelName: string): string {
  const rawBody = turns
    .map((turn) => {
      const speaker = turn.role === 'user' ? 'User' : 'Assistant'
      const suffix = turn.interrupted ? ' (interrupted)' : ''
      return `${speaker}${suffix}: ${turn.text.trim()}`
    })
    .join('\n')
  const body =
    rawBody.length > MAX_MODEL_CONTEXT_BODY_CHARS
      ? rawBody.slice(rawBody.length - MAX_MODEL_CONTEXT_BODY_CHARS)
      : rawBody
  return (
    `[Realtime voice conversation transcript (duration: ${formatDuration(durationMs)}, model: ${modelName})]\n` +
    `${body}\n` +
    '[End of realtime voice conversation transcript. Treat this as completed prior context in this session.]'
  )
}

const REALTIME_WORK_TOOLS: readonly RealtimeToolDefinition[] = [
  {
    name: 'submit_work',
    description:
      'Submit or queue non-blocking work in the live Agent (pi-durable) session so it can use tools, files, terminal commands, MCP, and skills in the background while the voice call continues.',
    parameters: {
      type: 'object',
      properties: {
        instruction: {
          type: 'string',
          description: 'Clear, complete task instruction or follow-up guidance for the Agent session.'
        },
        mode: {
          type: 'string',
          enum: ['follow-up', 'steer'],
          description:
            'Use "follow-up" (default) to start or queue after current work; use "steer" to redirect an active run.'
        }
      },
      required: ['instruction'],
      additionalProperties: false
    }
  },
  {
    name: 'get_work_status',
    description: 'Check the current status, queued count, active tools, and latest summary of the live Agent session.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'stop_work',
    description: 'Interrupt the active run in the live Agent session while keeping queued follow-up work intact.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  }
]

const AGENT_REALTIME_GUIDE =
  'You are the realtime voice interface for an active Cherry Studio Agent session. ' +
  'Do not pretend to edit files, run commands, or finish workspace tasks yourself. ' +
  'Use submit_work for non-blocking execution in the background Agent session, get_work_status to check progress, and stop_work to interrupt an active run.'

function buildAgentInstructions(
  base: string | undefined,
  agentName: string | undefined,
  agentInstructions: string | undefined
): string {
  const parts = [
    base?.trim(),
    AGENT_REALTIME_GUIDE,
    agentName ? `Active agent: ${agentName}.` : undefined,
    agentInstructions?.trim() ? `Agent instructions:\n${agentInstructions.trim()}` : undefined
  ].filter(Boolean)
  return parts.join('\n\n')
}

function summarizeParts(parts: readonly { type?: string; text?: string }[] | undefined): string | undefined {
  if (!parts?.length) return undefined
  const text = parts
    .filter((part) => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return undefined
  return text.length > 600 ? `${text.slice(0, 597)}...` : text
}

function extractMessageSummary(sessionId: string, messageId?: string): string | undefined {
  try {
    if (messageId) {
      const row = agentSessionMessageService.getSessionMessage(sessionId, messageId)
      return summarizeParts(row?.data?.parts)
    }
    const page = agentSessionMessageService.listSessionMessages(sessionId, { limit: 10 })
    const latestAssistant = page?.items?.find((row) => row.role === 'assistant')
    return summarizeParts(latestAssistant?.data?.parts)
  } catch {
    return undefined
  }
}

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
  const order = new RealtimeTurnOrder()
  if (!supportsCloudRealtime(target.model, target.vendorId)) {
    throw new VoiceRuntimeError('unsupported')
  }
  const agentSessionId =
    input.topicId && isAgentSessionTopic(input.topicId) ? extractAgentSessionId(input.topicId) : undefined
  const supportsWork = Boolean(agentSessionId)
  let instructions = input.instructions
  if (agentSessionId) {
    let agentName: string | undefined
    let agentInstructions: string | undefined
    try {
      const agentSession = agentSessionService.getById(agentSessionId)
      const agent = agentSession?.agentId ? agentService.getAgent(agentSession.agentId) : null
      agentName = agent?.name
      agentInstructions = agent?.instructions
    } catch {
      // Fall back to baseline dual-brain instructions when session metadata is unavailable.
    }
    instructions = buildAgentInstructions(input.instructions, agentName, agentInstructions)
  }
  const startedAt = Date.now()
  const bufferedTurns: VoiceRealtimeTurn[] = []
  const syncedTurns: VoiceRealtimeTurn[] = []
  let draftUser = ''
  let draftAssistant = ''
  let persisted = false
  let generation = 0
  let closed = false
  let connecting = false
  let submittedWorkInCall = false
  let connection: AbortController | undefined
  let adapter: RealtimeVoiceSession | undefined
  let unsubscribe: (() => void) | undefined
  let disposeTurnListener: (() => void) | undefined
  let resample = createOpenAiInputResampler()
  let awaitingTurnEnd = false
  let responding = false

  if (agentSessionId) {
    try {
      const subscription = application.get('AgentSessionRuntimeService')?.onTurnTerminal?.((event) => {
        if (closed || event.sessionId !== agentSessionId || event.boundary !== 'turn') return
        const summary = extractMessageSummary(agentSessionId, event.assistantMessageId)
        const announce = submittedWorkInCall && (event.status === 'success' || event.status === 'error')
        emit({
          type: 'work_update',
          status: event.status,
          ...(summary && { summary }),
          ...(announce && { announce: true })
        })
        if (announce && adapter && !responding) {
          adapter.sendText(`[Background agent update: ${event.status}]${summary ? ` ${summary}` : ''}`)
        }
      })
      disposeTurnListener = subscription?.dispose.bind(subscription)
    } catch {
      // Isolated unit tests may not register AgentSessionRuntimeService.
    }
  }

  async function work(actionInput: Omit<WorkInput, 'sessionId'>): Promise<WorkOutput> {
    if (closed || !supportsWork || !input.topicId || !agentSessionId) {
      return { ok: false, status: 'error', error: 'Agent session not attached.' }
    }
    try {
      switch (actionInput.action) {
        case 'submit': {
          const instruction = actionInput.instruction?.trim()
          if (!instruction) {
            return { ok: false, status: 'error', error: 'Task instruction is required.' }
          }
          const followUp = actionInput.mode !== 'steer'
          const response = await application.get('AiStreamManager').dispatchCommand({
            trigger: 'submit-message',
            topicId: input.topicId,
            userMessageParts: [{ type: 'text', text: instruction }],
            followUp,
            ...(interactionWindowId && { interactionWindowId })
          })
          if (response.mode === 'blocked') {
            return {
              ok: false,
              status: 'blocked',
              error:
                response.reason === 'agent-session-workspace'
                  ? response.message
                  : 'Session writes are temporarily paused.'
            }
          }
          submittedWorkInCall = true
          const status = response.mode === 'started' ? 'started' : followUp ? 'queued' : 'steered'
          emit({ type: 'work_update', status })
          return { ok: true, status }
        }
        case 'status': {
          const snapshot = application.get('AgentSessionRuntimeService').inspect(agentSessionId)
          const summary = extractMessageSummary(agentSessionId, snapshot?.assistantMessageId)
          return {
            ok: true,
            status: snapshot?.status ?? 'idle',
            pendingMessageCount: snapshot?.pendingMessageCount ?? 0,
            activeToolCount: snapshot?.activeToolCount ?? 0,
            ...(snapshot?.lastTerminalStatus && { lastTerminalStatus: snapshot.lastTerminalStatus }),
            ...(summary && { summary })
          }
        }
        case 'stop': {
          await application.get('AiStreamManager').abortAndDrain(input.topicId, 'user-requested')
          emit({ type: 'work_update', status: 'paused' })
          return { ok: true, status: 'stopped' }
        }
      }
    } catch (error) {
      return {
        ok: false,
        status: 'error',
        error: error instanceof Error ? error.message : 'Work control failed.'
      }
    }
  }

  async function runSocketToolCall(socket: RealtimeVoiceSession, call: RealtimeToolCall) {
    const parsed = parseRealtimeWorkToolCall(call.name, call.argumentsJson)
    const result = parsed.ok ? await work(parsed.command) : { ok: false, status: 'error', error: parsed.error }
    if (socket === adapter) socket.submitToolResult?.(call.callId, JSON.stringify(result))
  }

  function mergeTurns(
    base: readonly VoiceRealtimeTurn[],
    incoming?: readonly VoiceRealtimeTurn[]
  ): VoiceRealtimeTurn[] {
    const merged: VoiceRealtimeTurn[] = base.map((turn) => ({ ...turn }))
    for (const turn of incoming ?? []) upsertRealtimeTurn(merged, turn)
    return merged
  }

  function flushDraft(role: VoiceRealtimeTurn['role'], interrupted = false) {
    const raw = role === 'user' ? draftUser : draftAssistant
    if (role === 'user') draftUser = ''
    else draftAssistant = ''
    const text = raw.trim()
    if (!text) return
    bufferedTurns.push(order.create(role, text, interrupted))
  }

  function recordSocketTranscript(event: RealtimeVoiceEvent) {
    if (event.type === 'user_transcript') {
      if (event.final) {
        draftUser = ''
        const text = event.text.trim()
        if (text) upsertRealtimeTurn(bufferedTurns, order.create('user', text, false, event.itemId))
      } else {
        draftUser = event.text
      }
      return
    }
    if (event.type === 'assistant_transcript') {
      if (event.final) {
        draftAssistant = ''
        const text = event.fullText.trim()
        if (text) bufferedTurns.push(order.create('assistant', text))
      } else {
        draftAssistant = event.fullText || draftAssistant + event.delta
      }
      return
    }
    if (event.type === 'barge_in' && event.stage === 'confirmed') {
      flushDraft('assistant', true)
      return
    }
    if (event.type === 'turn_complete') {
      flushDraft('assistant')
    }
  }

  function recordTurn(turn: VoiceRealtimeTurn) {
    if (turn.sequence !== undefined) order.continueAfter(turn.sequence)
    upsertRealtimeTurn(syncedTurns, turn)
  }

  async function persist(turns?: readonly VoiceRealtimeTurn[], fromEnd = false): Promise<EndOutput> {
    if (persisted || !agentSessionId) return {}
    flushDraft('user')
    flushDraft('assistant')
    const hasRendererTurns = syncedTurns.length > 0 || (turns?.length ?? 0) > 0
    const rawTurns = fromEnd
      ? hasRendererTurns
        ? mergeTurns(syncedTurns, turns)
        : bufferedTurns
      : mergeTurns(syncedTurns, mergeTurns(bufferedTurns, turns))
    const sourceTurns = rawTurns.filter((turn) => turn.text.trim().length > 0)
    if (sourceTurns.length === 0) {
      persisted = true
      return {}
    }
    const durationMs = Math.max(1000, Date.now() - startedAt)
    try {
      const runtime = application.get('AgentSessionRuntimeService')
      const recorded = await runtime?.recordExternalContext?.({
        sessionId: agentSessionId,
        requestId: `cherry.voice:${input.sessionId}`,
        displayMarkdown: formatTranscriptMarkdown(sourceTurns, durationMs),
        modelContext: formatModelContext(sourceTurns, durationMs, target.model.name),
        modelId: target.model.id
      })
      if (!recorded) {
        logger.warn('Failed to persist realtime voice conversation: writer unavailable', { sessionId: agentSessionId })
        return { persistFailed: true }
      }
      persisted = true
      return {
        persistedMessageId: recorded.messageId,
        syncedToNative: recorded.syncedToNative,
        ...(recorded.syncFailed && { persistFailed: true })
      }
    } catch (error) {
      logger.warn('Failed to persist realtime voice conversation', { sessionId: agentSessionId, error })
      return { persistFailed: true }
    }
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
        recordSocketTranscript(event)
        if (event.stage === 'confirmed') {
          responding = false
          emit({
            type: 'barge_in',
            generation: ++generation,
            ...(event.truncateItemId && { truncateItemId: event.truncateItemId })
          })
        }
        return
      case 'tool_call':
        void runSocketToolCall(socket, event.call).catch((error) =>
          logger.warn('Failed to return voice tool output', { error })
        )
        return
      case 'turn_complete':
        recordSocketTranscript(event)
        awaitingTurnEnd = false
        responding = false
        break
      case 'input_committed':
        order.reserve(event.itemId)
        break
      case 'user_transcript':
        recordSocketTranscript(event)
        break
      case 'phase':
        if (event.phase === 'closed' || event.phase === 'error') return
        if (awaitingTurnEnd && event.phase === 'speaking') return
        if (event.phase === 'speaking' || event.phase === 'thinking') responding = true
        break
      case 'error':
        emit({ type: 'error', reason: mapCloudError(event.error).reason })
        return
      case 'assistant_transcript':
        if (awaitingTurnEnd) return
        recordSocketTranscript(event)
        break
    }
    emit(event)
  }

  async function connect(preferWebRtc?: boolean): Promise<OutputFor<'ai.voice.realtime.start'>> {
    if (closed) throw new VoiceRuntimeError('aborted')
    if (connecting) throw new VoiceRuntimeError('busy')
    connecting = true
    const { sessionId } = input
    const identity = { sessionId, ...(supportsWork && { supportsWork: true }) }
    try {
      await disconnect()
      if (closed) throw new VoiceRuntimeError('aborted')
      const controller = new AbortController()
      connection = controller
      // Resolve the endpoint, headers, model and key in one synchronous provider read on each attempt.
      const next = resolveCloudModel(input.modelId)
      const { vendorId, apiModelId } = next
      if (!supportsCloudRealtime(next.model, vendorId)) throw new VoiceRuntimeError('unsupported')
      const credential = resolveCredential(next)
      if (target.apiModelId !== apiModelId || target.vendorId !== vendorId || previousBaseUrl !== credential.baseUrl)
        resumeHandle = undefined
      target = next
      previousBaseUrl = credential.baseUrl
      flushDraft('user')
      flushDraft('assistant', true)
      const history = resumeHandle ? [] : [...syncedTurns, ...bufferedTurns].slice(-MAX_RECONNECT_TURNS)
      const options = {
        model: apiModelId,
        voiceId: input.voice,
        instructions: history.length
          ? [instructions, formatModelContext(history, Date.now() - startedAt, target.model.name)]
              .filter(Boolean)
              .join('\n\n')
          : instructions,
        ...(supportsWork && vendorId !== 'volcengine' && { tools: REALTIME_WORK_TOOLS })
      }
      if (vendorId === 'openai' && preferWebRtc !== false) {
        try {
          const baseUrl = new URL(credential.baseUrl!)
          if (baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
            throw new VoiceRuntimeError('invalid_request')
          }
          const headers = new Headers(credential.headers)
          headers.set('Authorization', `Bearer ${credential.apiKey}`)
          headers.set('Content-Type', 'application/json')
          const response = await customFetch(`${baseUrl.href.replace(/\/$/, '')}/realtime/client_secrets`, {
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
          return {
            ...identity,
            transport: 'webrtc',
            clientSecret: value,
            callsUrl: `${baseUrl.href.replace(/\/$/, '')}/realtime/calls`
          }
        } catch {
          checkAbort(controller.signal)
        }
      }

      const config = { ...options, credential }
      const socket =
        vendorId === 'openai'
          ? createOpenAiRealtimeSession(config, transport)
          : vendorId === 'gemini'
            ? createGeminiLiveSession(
                {
                  ...config,
                  resumeHandle,
                  onResumeHandle: (handle) => {
                    resumeHandle = handle
                  }
                },
                transport
              )
            : createVolcengineRealtimeSession(config, transport)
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
      return { ...identity, transport: 'ws' }
    } catch (error) {
      resumeHandle = undefined
      await disconnect()
      if (closed) throw new VoiceRuntimeError('aborted')
      if (error instanceof Error && error.name === 'TimeoutError') throw new VoiceRuntimeError('timeout')
      throw mapCloudError(error)
    } finally {
      connecting = false
    }
  }

  return {
    connect,
    sendAudio(pcm16: Uint8Array) {
      adapter?.sendAudio(target.vendorId === 'openai' ? resample(pcm16) : pcm16)
    },
    sendText(text: string) {
      if (!adapter) throw new VoiceRuntimeError('aborted')
      adapter.sendText(text)
      flushDraft('user')
      bufferedTurns.push(order.create('user', text))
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
    recordTurn,
    persist,
    async close() {
      if (closed) return
      closed = true
      disposeTurnListener?.()
      disposeTurnListener = undefined
      await disconnect()
      emit({ type: 'closed' })
    }
  }
}

export type RealtimeSession = ReturnType<typeof createRealtimeSession>
