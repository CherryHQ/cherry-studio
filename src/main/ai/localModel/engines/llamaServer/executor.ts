import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'

import type {
  LanguageModelV3GenerateResult,
  LanguageModelV3Prompt,
  LanguageModelV3FinishReason
} from '@ai-sdk/provider'
import { EventSourceParserStream, generateId } from '@ai-sdk/provider-utils'
import { Agent } from 'undici'

import {
  LLM_CONTEXT_OVERFLOW,
  LLM_INCOMPATIBLE_RUNTIME,
  LLM_OFFLOAD_FAILED,
  extractIncompatibleRuntimeDetail,
  type LlmLoadPlan,
  type LlmWorkerGenerateEvent
} from '../../capabilities/llm/protocol'
import { generationOutput, samplingOverrides, thinking, toolResultText, toolDefinition, messageText } from '../sdk'
import { nativeSession } from '../session'
import type { LlamaServerGenerationRequest } from './adapter'
import { isRealUserMessage, planContextShift, resolveContextShiftBudget } from './contextShift'
import {
  createToolCallAccumulator,
  formatLfmPythonicToolCalls,
  normalizeToolCallName,
  shouldInlineLfmToolCalls
} from './toolCallNormalization'

interface ResidentServer extends LlmLoadPlan {
  pid?: number
  gpuLayers?: number
  pending: number[]
  executable: string
  model: string
  projector?: string
  imageMinTokens?: number
  ffmpegDir?: string
  context: number
  effectiveContextSize?: number
  inlinePythonicToolCalls?: boolean
  url: string
  key: string
  connection: Agent
  stop: () => Promise<void>
}

let resident: ResidentServer | undefined

export async function stopMultimodalServer(): Promise<void> {
  const previous = resident
  resident = undefined
  await previous?.stop()
}

const DIAGNOSTIC_LINE_LIMIT = 80
const DIAGNOSTIC_CHAR_LIMIT = 600
const PRIORITY_DIAGNOSTIC_RE =
  /^\s*[\d.]+\s+E\s|\b(?:error|failed|out of (?:device )?memory|ErrorOutOfDeviceMemory|unknown (?:model architecture|pre-tokenizer))\b/i
const BOILERPLATE_DIAGNOSTIC_RE = /\b(?:exiting due to model loading error|cleaning up before exit)\b/i

export function formatLlamaServerExitDiagnostic(lines: string[]): string {
  const unique = (items: string[]) => {
    const seen = new Set<string>()
    const result: string[] = []
    for (const raw of items) {
      const line = raw.trim()
      if (!line || seen.has(line)) continue
      seen.add(line)
      result.push(line)
    }
    return result
  }

  const cleaned = unique(lines)
  const prioritized = cleaned.filter((line) => PRIORITY_DIAGNOSTIC_RE.test(line))
  const specific = prioritized.filter((line) => !BOILERPLATE_DIAGNOSTIC_RE.test(line))
  const chosen = specific.length > 0 ? specific : prioritized.length > 0 ? prioritized : cleaned.slice(-6)
  const joined = chosen.join('\n')
  return joined.length > DIAGNOSTIC_CHAR_LIMIT ? `${joined.slice(0, DIAGNOSTIC_CHAR_LIMIT)}…` : joined
}

export async function loadServer(input: LlamaServerGenerationRequest, signal: AbortSignal) {
  if (
    resident?.model === input.modelPath &&
    resident.context === input.runtime.maxContextSize &&
    resident.executable === input.executable &&
    resident.projector === input.projector &&
    resident.imageMinTokens === input.imageMinTokens &&
    resident.ffmpegDir === input.ffmpegDir
  ) {
    return resident
  }
  await stopMultimodalServer()
  signal.throwIfAborted()
  if (!input.loadPlan) throw new Error('Missing local memory plan')
  const { backend, slots, cuda } = input.loadPlan
  const { executable, projector, ffmpegDir } = input
  const key = randomBytes(32).toString('hex')
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(?:LLAMA_|GGML_BACKEND_PATH$)/i.test(name))
  )
  if (backend === 'cuda') {
    if (!cuda) throw Object.assign(new Error('CUDA runtime unavailable'), { code: LLM_OFFLOAD_FAILED })
    env.GGML_BACKEND_PATH = cuda.plugin
    const key =
      process.platform === 'win32'
        ? (Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH')
        : 'LD_LIBRARY_PATH'
    env[key] = [cuda.runtimeDir, env[key]].filter(Boolean).join(path.delimiter)
  }
  const args = [
    '--model',
    input.modelPath,
    ...(projector ? ['--mmproj', projector] : []),
    ...(projector && input.imageMinTokens ? ['--image-min-tokens', String(input.imageMinTokens)] : []),
    ...(ffmpegDir ? ['--video-ffmpeg-dir', ffmpegDir] : []),
    '--ctx-size',
    String(input.runtime.maxContextSize * slots),
    '--parallel',
    String(slots),
    '--fit',
    backend === 'cpu' ? 'off' : 'on',
    ...(input.loadPlan.fitTargetMiB !== undefined ? ['--fit-target', String(input.loadPlan.fitTargetMiB)] : []),
    '--cache-ram',
    '0',
    ...(backend === 'cuda' || backend === 'vulkan'
      ? ['--device', backend === 'cuda' ? 'CUDA0' : 'Vulkan0', '--split-mode', 'none']
      : []),
    '--reasoning',
    'off',
    '--verbosity',
    '4',
    ...(backend === 'cpu'
      ? ['--device', 'none', '--gpu-layers', '0', '--no-mmproj-offload']
      : ['--gpu-layers', 'auto']),
    '--host',
    '127.0.0.1',
    '--port',
    '0',
    '--offline',
    '--no-webui',
    '--log-colors',
    'off'
  ]
  const child = spawn(executable, args, {
    cwd: path.dirname(executable),
    // llama.cpp's managed child exits on stdin EOF, including when Electron kills the utility process.
    env: { ...env, LLAMA_SERVER_ROUTER_PORT: '0', LLAMA_API_KEY: key },
    stdio: ['pipe', 'ignore', 'pipe'],
    windowsHide: true
  })
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
  const stop = async () => {
    child.stdin.end()
    child.kill()
    await closed
  }
  let device: string | undefined
  let gpuLayers: number | undefined
  let totalLayers: number | undefined
  const recentLines: string[] = []
  const url = await new Promise<string>((resolve, reject) => {
    const abort = () => {
      child.kill()
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
    const lines = createInterface({ input: child.stderr })
    const cleanup = () => {
      lines.removeListener('line', onLine)
      signal.removeEventListener('abort', abort)
    }
    const onLine = (line: string) => {
      const trimmed = line.trim()
      if (trimmed) {
        recentLines.push(trimmed)
        if (recentLines.length > DIAGNOSTIC_LINE_LIMIT) recentLines.shift()
      }
      const observed = /using device (Vulkan|CUDA|Metal|MTL)/i.exec(line)?.[1].toLowerCase()
      if (observed) device = observed === 'mtl' ? 'metal' : observed
      const offload = /offloaded (\d+)\/(\d+) layers to GPU/.exec(line)
      if (offload) {
        gpuLayers = Number(offload[1])
        totalLayers = Number(offload[2])
      }
      const match = /listening on (http:\/\/127\.0\.0\.1:\d+)\s*$/.exec(line)
      if (match) {
        cleanup()
        if (backend !== 'cpu' && (device !== backend || !gpuLayers || !totalLayers || gpuLayers > totalLayers)) {
          reject(
            Object.assign(
              new Error(
                'Local GPU runtime did not load layers on the selected GPU. Reduce the context size or select CPU.'
              ),
              { code: LLM_OFFLOAD_FAILED }
            )
          )
          return
        }
        resolve(match[1])
      }
    }
    lines.on('line', onLine)
    child.once('error', reject)
    child.once('close', (code) => {
      cleanup()
      if (resident?.key === key) resident = undefined
      const diagnostic = formatLlamaServerExitDiagnostic(recentLines)
      const error = new Error(`Local llama-server exited (${code}): ${diagnostic}`)
      if (extractIncompatibleRuntimeDetail(diagnostic)) {
        reject(Object.assign(error, { code: LLM_INCOMPATIBLE_RUNTIME }))
        return
      }
      reject(error)
    })
  }).catch(async (error) => {
    await stop()
    throw error
  })
  // A dedicated direct connection keeps attachments on loopback even when a global proxy is installed.
  const connection = new Agent({ headersTimeout: 0, bodyTimeout: 0 })
  let exited = false
  child.once('close', () => {
    exited = true
    void connection.destroy()
  })
  let effectiveContextSize: number | undefined
  let inlinePythonicToolCalls = false
  try {
    const propsRes = await connection.request({
      origin: url,
      path: '/props',
      method: 'GET',
      signal,
      headers: { Authorization: `Bearer ${key}` }
    })
    if (propsRes.statusCode === 200) {
      const props = (await propsRes.body.json()) as {
        default_generation_settings?: { n_ctx?: number }
        chat_template?: unknown
        chat_template_caps?: { supports_tool_calls?: unknown; supports_tools?: unknown }
      }
      const nCtx = props.default_generation_settings?.n_ctx
      if (typeof nCtx === 'number' && Number.isInteger(nCtx) && nCtx > 0) effectiveContextSize = nCtx
      inlinePythonicToolCalls = shouldInlineLfmToolCalls(props)
    } else {
      await propsRes.body.dump()
    }
  } catch {
    // Best-effort probe; keep effectiveContextSize undefined when /props is unavailable.
  }
  if (signal.aborted) {
    void connection.destroy()
    await stop()
    signal.throwIfAborted()
  }
  if (exited || child.exitCode !== null || child.signalCode !== null) {
    void connection.destroy()
    throw new Error('Local multimodal runtime exited before initialization completed')
  }
  resident = {
    pid: child.pid,
    backend,
    slots,
    gpuLayers,
    pending: Array<number>(slots).fill(0),
    executable,
    model: input.modelPath,
    projector,
    imageMinTokens: input.imageMinTokens,
    ffmpegDir,
    context: input.runtime.maxContextSize,
    effectiveContextSize,
    inlinePythonicToolCalls,
    url,
    key,
    connection,
    stop
  }
  return resident
}

function chatMessages(history: LanguageModelV3Prompt, replay: boolean, inlinePythonicToolCalls = false) {
  const lastUser = replay ? history.findLastIndex(isRealUserMessage) : -1
  const messages: Record<string, unknown>[] = []
  for (const [index, message] of history.entries()) {
    if (message.role === 'tool') {
      for (const part of message.content)
        if (part.type === 'tool-result')
          messages.push({ role: 'tool', tool_call_id: part.toolCallId, content: toolResultText(part.output) })
    } else if (message.role === 'assistant') {
      const toolCallParts = message.content.filter((part) => part.type === 'tool-call')
      // Only the current tool loop needs Qwen's reasoning to continue. Keep older turns out of the prompt.
      const reasoning =
        toolCallParts.length && lastUser >= 0 && index > lastUser
          ? message.content.flatMap((part) => (part.type === 'reasoning' ? [part.text] : [])).join('\n')
          : undefined
      if (inlinePythonicToolCalls && toolCallParts.length > 0) {
        const text = messageText(message)
        const pythonic = formatLfmPythonicToolCalls(toolCallParts)
        messages.push({
          role: 'assistant',
          content: text ? `${text}\n${pythonic}` : pythonic,
          ...(reasoning && { reasoning_content: reasoning })
        })
      } else {
        const calls = toolCallParts.map((call) => ({
          id: call.toolCallId,
          type: 'function',
          function: { name: call.toolName, arguments: JSON.stringify(call.input ?? {}) }
        }))
        messages.push({
          role: 'assistant',
          content: messageText(message),
          ...(calls.length && { tool_calls: calls }),
          ...(reasoning && { reasoning_content: reasoning })
        })
      }
    } else if (message.role === 'user' && message.content.some((part) => part.type === 'file')) {
      const content = message.content.map((part) => {
        if (part.type === 'text') return { type: 'text', text: part.text }
        if (typeof part.data !== 'string') throw new Error('Expected inline media')
        if (part.mediaType.startsWith('image/'))
          return { type: 'image_url', image_url: { url: `data:${part.mediaType};base64,${part.data}` } }
        if (part.mediaType.startsWith('audio/')) return { type: 'input_audio', input_audio: { data: part.data } }
        return { type: 'input_video', input_video: { data: part.data } }
      })
      messages.push({ role: 'user', content })
    } else messages.push({ role: message.role, content: messageText(message) })
  }
  return messages
}

interface ChatChunk {
  prompt_progress?: { processed: number; total: number }
  choices?: Array<{
    finish_reason?: string
    delta: {
      content?: string
      reasoning_content?: string
      tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>
    }
  }>
  usage?: { prompt_tokens: number; completion_tokens: number }
  error?: { message: string }
}

export async function generateMultimodal(
  input: LlamaServerGenerationRequest,
  signal: AbortSignal,
  emit: (event: LlmWorkerGenerateEvent) => void
): Promise<LanguageModelV3GenerateResult> {
  const server = await loadServer(input, signal)
  signal.throwIfAborted()
  const { slots } = server
  // Keep the last slot for titles so they don't evict the main conversation's prompt cache.
  let slot = input.utilityTask ? slots - 1 : 0
  if (!input.utilityTask) {
    for (let i = 1; i < slots - 1; i++) if (server.pending[i] < server.pending[slot]) slot = i
  }
  server.pending[slot]++
  try {
    return await complete(server, slot, input, signal, emit)
  } finally {
    server.pending[slot]--
  }
}

async function complete(
  server: ResidentServer,
  slot: number,
  input: LlamaServerGenerationRequest,
  signal: AbortSignal,
  emit: (event: LlmWorkerGenerateEvent) => void,
  enableThinking = !input.utilityTask && thinking(input),
  output = generationOutput(input.stream, emit),
  previousTokens = 0
): Promise<LanguageModelV3GenerateResult> {
  const sampling = { ...input.runtime.sampling, ...samplingOverrides(input) }
  const buildPromptPayload = (promptSlice: LanguageModelV3Prompt) => ({
    messages: chatMessages(
      promptSlice,
      enableThinking && !!input.tools?.length,
      Boolean(server.inlinePythonicToolCalls)
    ),
    tools: input.tools?.map((tool) => ({ type: 'function', function: toolDefinition(tool) })),
    chat_template_kwargs: { enable_thinking: enableThinking }
  })
  const fullPayload = buildPromptPayload(input.prompt)
  async function post(endpoint: string, body: unknown) {
    const response = await server.connection.request({
      origin: server.url,
      path: endpoint,
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${server.key}`
      },
      body: JSON.stringify(body)
    })
    if (response.statusCode !== 200) {
      const raw = await response.body.text()
      let error: { error?: { type?: string; message?: string; n_ctx?: number; n_prompt_tokens?: number } } | undefined
      try {
        error = JSON.parse(raw) as {
          error?: { type?: string; message?: string; n_ctx?: number; n_prompt_tokens?: number }
        }
      } catch {
        // Non-JSON error response (e.g. plain text or empty body from llama-server).
      }
      const fallbackMessage = raw.trim() || `Local inference failed (HTTP ${response.statusCode})`
      const isOverflow = error?.error?.type === 'exceed_context_size_error'
      const nCtx = error?.error?.n_ctx
      throw Object.assign(new Error(error?.error?.message ?? fallbackMessage), {
        statusCode: response.statusCode,
        ...(isOverflow && { code: LLM_CONTEXT_OVERFLOW }),
        ...(isOverflow && typeof nCtx === 'number' && Number.isInteger(nCtx) && nCtx > 0 && { nCtx })
      })
    }
    return response
  }
  const measureOptionalInputTokens = async (payload: ReturnType<typeof buildPromptPayload>) => {
    try {
      const response = await post('/v1/chat/completions/input_tokens', payload)
      const { input_tokens: count } = (await response.body.json()) as { input_tokens?: unknown }
      return typeof count === 'number' && Number.isFinite(count) && count >= 0 ? count : undefined
    } catch (error) {
      const statusCode = (error as { statusCode?: unknown }).statusCode
      if (statusCode === 404 || statusCode === 405 || statusCode === 501) return undefined
      throw error
    }
  }
  const configuredInputLimit =
    typeof input.maxInputTokens === 'number' && Number.isFinite(input.maxInputTokens) && input.maxInputTokens > 0
      ? input.maxInputTokens
      : undefined
  const resolveSlotContext = () =>
    typeof server.effectiveContextSize === 'number' && server.effectiveContextSize > 0
      ? server.effectiveContextSize
      : server.context > 0
        ? server.context
        : undefined
  let initialCount: number | undefined
  if (configuredInputLimit !== undefined) {
    const response = await post('/v1/chat/completions/input_tokens', fullPayload)
    const { input_tokens: count } = (await response.body.json()) as { input_tokens?: unknown }
    if (typeof count === 'number' && Number.isFinite(count) && count >= 0) {
      initialCount = count
      if (count > configuredInputLimit) {
        throw Object.assign(
          new Error(
            `Prompt contains ${count} tokens and exceeds the configured input limit of ${configuredInputLimit}`
          ),
          { code: LLM_CONTEXT_OVERFLOW }
        )
      }
    }
  }
  const plan = planContextShift(input.prompt)
  const fitPromptToContext = async (
    slotContext: number | undefined,
    measuredFullCount?: number
  ): Promise<{
    prompt: LanguageModelV3Prompt
    payload: ReturnType<typeof buildPromptPayload>
    droppedRounds: number
  }> => {
    const unchanged = { prompt: input.prompt, payload: fullPayload, droppedRounds: 0 }
    if (plan.droppableRounds.length === 0 || slotContext === undefined) return unchanged
    const budget = resolveContextShiftBudget(slotContext, input.maxOutputTokens)
    if (!budget) return unchanged
    const fullCount = measuredFullCount ?? (await measureOptionalInputTokens(fullPayload))
    if (fullCount === undefined || fullCount <= budget.shiftTarget) return unchanged
    const measureDropped = async (dropCount: number) => {
      const promptSlice = plan.dropOldestRounds(dropCount)
      const payload = buildPromptPayload(promptSlice)
      const count = await measureOptionalInputTokens(payload)
      return { prompt: promptSlice, payload, count, droppedRounds: dropCount }
    }
    const one = await measureDropped(1)
    if (one.count === undefined) return unchanged
    if (one.count <= budget.shiftTarget) return { prompt: one.prompt, payload: one.payload, droppedRounds: 1 }
    const maxDrop = plan.droppableRounds.length
    if (maxDrop === 1) {
      if (one.count > budget.hardLimit) {
        throw Object.assign(
          new Error(`Prompt contains ${one.count} tokens and exceeds the available context size of ${slotContext}`),
          { code: LLM_CONTEXT_OVERFLOW }
        )
      }
      return { prompt: one.prompt, payload: one.payload, droppedRounds: 1 }
    }
    const minimal = await measureDropped(maxDrop)
    if (minimal.count === undefined) return unchanged
    if (minimal.count > budget.hardLimit) {
      throw Object.assign(
        new Error(`Prompt contains ${minimal.count} tokens and exceeds the available context size of ${slotContext}`),
        { code: LLM_CONTEXT_OVERFLOW }
      )
    }
    if (minimal.count > budget.shiftTarget) {
      return { prompt: minimal.prompt, payload: minimal.payload, droppedRounds: maxDrop }
    }
    let low = 2
    let high = maxDrop
    let best = minimal
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      const candidate = await measureDropped(mid)
      if (candidate.count === undefined) return unchanged
      if (candidate.count <= budget.shiftTarget) {
        best = candidate
        high = mid
      } else {
        low = mid + 1
      }
    }
    return { prompt: best.prompt, payload: best.payload, droppedRounds: best.droppedRounds }
  }
  const sendCompletion = (payload: ReturnType<typeof buildPromptPayload>) =>
    post('/v1/chat/completions', {
      ...payload,
      id_slot: slot,
      return_progress: true,
      stream: true,
      stream_options: { include_usage: true },
      temperature: sampling.temperature,
      top_p: sampling.topP,
      top_k: sampling.topK,
      presence_penalty: sampling.presencePenalty,
      max_tokens: input.maxOutputTokens,
      // Cap thinking tokens to 0 when disabled so models ignoring enable_thinking (e.g. gpt-oss Harmony) skip analysis.
      ...(!enableThinking && { reasoning_budget_tokens: 0 })
    })
  const currentSlotContext = resolveSlotContext()
  let active = await fitPromptToContext(currentSlotContext, initialCount)
  let response
  try {
    response = await sendCompletion(active.payload)
  } catch (error) {
    const err = error as { code?: unknown; nCtx?: unknown }
    if (err.code !== LLM_CONTEXT_OVERFLOW || plan.droppableRounds.length === 0) throw error
    const reportedNCtx =
      typeof err.nCtx === 'number' && Number.isInteger(err.nCtx) && err.nCtx > 0 ? err.nCtx : undefined
    if (
      reportedNCtx !== undefined &&
      (server.effectiveContextSize === undefined || reportedNCtx < server.effectiveContextSize)
    ) {
      server.effectiveContextSize = reportedNCtx
    }
    const nextSlotContext = resolveSlotContext()
    if (nextSlotContext === undefined || (currentSlotContext !== undefined && nextSlotContext >= currentSlotContext)) {
      throw error
    }
    const refitted = await fitPromptToContext(nextSlotContext)
    if (refitted.droppedRounds <= active.droppedRounds) throw error
    active = refitted
    response = await sendCompletion(active.payload)
  }
  let hasReasoning = false
  let hasSuppressedReasoning = false
  let hasAnswer = false
  const calls = createToolCallAccumulator()
  let finishReason: LanguageModelV3FinishReason['unified'] = 'other'
  let inputTokens = 0,
    outputTokens = 0
  const bytes = Readable.toWeb(response.body) as ReadableStream<Uint8Array<ArrayBuffer>>
  const events = bytes.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream())
  for await (const { data } of events) {
    if (data === '[DONE]') {
      // A thinking template can stop before giving an answer. Retry once, with the remaining output budget.
      if (enableThinking && hasReasoning && !hasAnswer && !calls.size && finishReason === 'stop') {
        const remaining = input.maxOutputTokens === undefined ? undefined : input.maxOutputTokens - outputTokens
        if (remaining === undefined || remaining > 0) {
          signal.throwIfAborted()
          return complete(
            server,
            slot,
            { ...input, prompt: active.prompt, maxOutputTokens: remaining },
            signal,
            emit,
            false,
            output,
            outputTokens
          )
        }
      }
      if (!enableThinking && hasSuppressedReasoning && !hasAnswer && !calls.size) {
        throw new Error(
          finishReason === 'length'
            ? 'Local model exhausted the output token limit in hidden reasoning before producing a response.'
            : 'Local model produced hidden reasoning without a visible response while thinking is disabled.'
        )
      }
      return output.finish(
        finishReason,
        inputTokens,
        outputTokens + previousTokens,
        calls.finalize().map((call) => ({
          type: 'tool-call' as const,
          toolCallId: call.id ?? generateId(),
          toolName: normalizeToolCallName(call.name, input.tools),
          input: call.args.trim() || '{}'
        }))
      )
    }
    const chunk: ChatChunk = JSON.parse(data)
    if (chunk.error) throw new Error(chunk.error.message)
    if (chunk.prompt_progress) {
      const { processed, total } = chunk.prompt_progress
      if (Number.isFinite(total) && total > 0 && Number.isFinite(processed) && processed >= 0 && processed <= total) {
        emit({ type: 'prefill', percent: Math.floor((100 * processed) / total) })
      }
    }
    if (chunk.usage) {
      inputTokens = chunk.usage.prompt_tokens
      outputTokens = chunk.usage.completion_tokens
    }
    const choice = chunk.choices?.[0]
    if (!choice?.delta) continue
    const { content, reasoning_content, tool_calls } = choice.delta
    if (reasoning_content) {
      if (enableThinking) {
        hasReasoning = true
        output.delta('reasoning', reasoning_content)
      } else {
        hasSuppressedReasoning ||= reasoning_content.trim().length > 0
      }
    }
    if (content) {
      hasAnswer ||= content.trim().length > 0
      output.delta('text', content)
    }
    for (const part of tool_calls ?? []) calls.push(part)
    if (choice.finish_reason === 'tool_calls') finishReason = 'tool-calls'
    else if (choice.finish_reason === 'stop' || choice.finish_reason === 'length') finishReason = choice.finish_reason
  }
  throw new Error('Local multimodal runtime disconnected before completing the response')
}

export default nativeSession<LlamaServerGenerationRequest>(
  async (input, signal) => {
    const server = await loadServer(input, signal)
    return {
      engine: input.engine,
      effectiveContextSize: server.effectiveContextSize,
      backend: server.backend,
      slots: server.slots,
      gpuLayers: server.gpuLayers,
      ...(server.pid !== undefined && { pids: [server.pid] })
    }
  },
  generateMultimodal,
  stopMultimodalServer,
  () => resident !== undefined
)
