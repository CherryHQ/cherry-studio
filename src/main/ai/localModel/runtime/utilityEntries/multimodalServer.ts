import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'

import { EventSourceParserStream } from '@ai-sdk/provider-utils'
import { Agent } from 'undici'

import {
  LLM_CONTEXT_OVERFLOW,
  LLM_OFFLOAD_FAILED,
  type LlmChatMessage,
  type LlmGenerateResult,
  type LlamaServerGenerationRequest,
  type LlmLoadPlan,
  type PrepareLlmLoad,
  type LlmWorkerGenerateEvent
} from '../../capabilities/llm/protocol'

interface ResidentServer extends LlmLoadPlan {
  gpuLayers?: number
  pending: number[]
  executable: string
  model: string
  projector?: string
  imageMinTokens?: number
  ffmpegDir?: string
  context: number
  effectiveContextSize?: number
  url: string
  key: string
  connection: Agent
  stop: () => Promise<void>
}

/** Serialize cold starts, then serve independent requests on the active server. */
let startup = Promise.resolve()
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

async function loadServer(input: LlamaServerGenerationRequest, signal: AbortSignal, prepare: PrepareLlmLoad) {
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
  const { backend, slots, cuda } = await prepare()
  signal.throwIfAborted()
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
    'off',
    '--cache-ram',
    '0',
    ...(backend === 'cuda' || backend === 'vulkan'
      ? ['--device', backend === 'cuda' ? 'CUDA0' : 'Vulkan0', '--split-mode', 'none']
      : []),
    '--reasoning',
    'off',
    '--verbosity',
    '4',
    ...(backend === 'cpu' ? ['--device', 'none', '--gpu-layers', '0', '--no-mmproj-offload'] : ['--gpu-layers', 'all']),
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
      device ??= /using device (Vulkan|CUDA|Metal)/i.exec(line)?.[1].toLowerCase()
      const offload = /offloaded (\d+)\/(\d+) layers to GPU/.exec(line)
      if (offload) {
        gpuLayers = Number(offload[1])
        totalLayers = Number(offload[2])
      }
      const match = /listening on (http:\/\/127\.0\.0\.1:\d+)\s*$/.exec(line)
      if (match) {
        cleanup()
        if (backend !== 'cpu' && (device !== backend || !gpuLayers || gpuLayers !== totalLayers)) {
          reject(
            Object.assign(
              new Error('Local GPU runtime did not fully offload the model. Reduce the context size or select CPU.'),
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
      reject(new Error(`Local llama-server exited (${code}): ${formatLlamaServerExitDiagnostic(recentLines)}`))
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
  try {
    const propsRes = await connection.request({
      origin: url,
      path: '/props',
      method: 'GET',
      signal,
      headers: { Authorization: `Bearer ${key}` }
    })
    if (propsRes.statusCode === 200) {
      const props = (await propsRes.body.json()) as { default_generation_settings?: { n_ctx?: number } }
      const nCtx = props.default_generation_settings?.n_ctx
      if (typeof nCtx === 'number' && Number.isInteger(nCtx) && nCtx > 0) effectiveContextSize = nCtx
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
    url,
    key,
    connection,
    stop
  }
  return resident
}

function chatMessages(history: LlmChatMessage[], thinking: boolean) {
  const messages: Record<string, unknown>[] = []
  for (const message of history) {
    if (message.role === 'user' && message.parts) {
      const content = message.parts.map((part) => {
        if (part.type === 'text') return part
        if (part.mediaType.startsWith('image/'))
          return { type: 'image_url', image_url: { url: `data:${part.mediaType};base64,${part.base64}` } }
        if (part.mediaType.startsWith('audio/')) return { type: 'input_audio', input_audio: { data: part.base64 } }
        return { type: 'input_video', input_video: { data: part.base64 } }
      })
      messages.push({ role: 'user', content })
    } else if (message.role === 'assistant' && message.toolCalls?.length) {
      const calls = message.toolCalls.map((call, i) => ({
        id: `call_${messages.length}_${i}`,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.params ?? {}) }
      }))
      messages.push({
        role: 'assistant',
        content: message.text,
        ...(thinking && message.reasoning && { reasoning_content: message.reasoning }),
        tool_calls: calls
      })
      message.toolCalls.forEach((call, i) =>
        messages.push({
          role: 'tool',
          tool_call_id: calls[i].id,
          content: typeof call.result === 'string' ? call.result : JSON.stringify(call.result)
        })
      )
    } else messages.push({ role: message.role, content: message.text })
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
      tool_calls?: Array<{ index: number; function?: { name?: string; arguments?: string } }>
    }
  }>
  usage?: { prompt_tokens: number; completion_tokens: number }
  error?: { message: string }
}

export async function generateMultimodal(
  input: LlamaServerGenerationRequest,
  signal: AbortSignal,
  emit: (event: LlmWorkerGenerateEvent) => void,
  prepare: PrepareLlmLoad
): Promise<LlmGenerateResult> {
  const ready = startup.then(() => loadServer(input, signal, prepare))
  startup = ready.then(
    () => undefined,
    () => undefined
  )
  const server = await ready
  signal.throwIfAborted()
  const { backend, slots, gpuLayers } = server
  emit({ type: 'context_info', effectiveContextSize: server.effectiveContextSize, backend, slots, gpuLayers })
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
  emit: (event: LlmWorkerGenerateEvent) => void
): Promise<LlmGenerateResult> {
  const sampling = { ...input.runtime.sampling, ...input.sampling }
  const prompt = {
    messages: chatMessages(input.messages, input.thinking),
    tools: input.tools?.map((tool) => ({ type: 'function', function: tool })),
    chat_template_kwargs: { enable_thinking: input.thinking }
  }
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
      let error: { error?: { type?: string; message?: string } } | undefined
      try {
        error = JSON.parse(raw) as { error?: { type?: string; message?: string } }
      } catch {
        // Non-JSON error response (e.g. plain text or empty body from llama-server).
      }
      const fallbackMessage = raw.trim() || `Local inference failed (HTTP ${response.statusCode})`
      throw Object.assign(
        new Error(error?.error?.message ?? fallbackMessage),
        error?.error?.type === 'exceed_context_size_error' ? { code: LLM_CONTEXT_OVERFLOW } : {}
      )
    }
    return response
  }
  if (input.maxInputTokens) {
    const response = await post('/v1/chat/completions/input_tokens', prompt)
    const { input_tokens: count } = (await response.body.json()) as { input_tokens: number }
    if (count > input.maxInputTokens) {
      throw Object.assign(
        new Error(`Prompt contains ${count} tokens and exceeds the configured input limit of ${input.maxInputTokens}`),
        { code: LLM_CONTEXT_OVERFLOW }
      )
    }
  }
  const response = await post('/v1/chat/completions', {
    ...prompt,
    id_slot: slot,
    return_progress: true,
    stream: true,
    stream_options: { include_usage: true },
    temperature: sampling.temperature,
    top_p: sampling.topP,
    top_k: sampling.topK,
    presence_penalty: sampling.presencePenalty,
    max_tokens: input.maxOutputTokens
  })
  let hasReasoning = false
  let hasAnswer = false
  const calls = new Map<number, { name: string; args: string }>()
  const result: LlmGenerateResult = {
    finishReason: 'other',
    usage: { inputTokens: 0, outputTokens: 0 },
    ...(server.effectiveContextSize !== undefined && { effectiveContextSize: server.effectiveContextSize })
  }
  const bytes = Readable.toWeb(response.body) as ReadableStream<Uint8Array<ArrayBuffer>>
  const events = bytes.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream())
  for await (const { data } of events) {
    if (data === '[DONE]') {
      // Some thinking templates occasionally stop inside the reasoning block after a tool result.
      // Retry once on the same slot, without replaying thoughts or re-executing existing tool calls.
      if (input.thinking && hasReasoning && !hasAnswer && !calls.size && result.finishReason === 'stop') {
        const remaining =
          input.maxOutputTokens === undefined ? undefined : input.maxOutputTokens - result.usage.outputTokens
        if (remaining === undefined || remaining > 0) {
          signal.throwIfAborted()
          const answer = await complete(
            server,
            slot,
            { ...input, thinking: false, maxOutputTokens: remaining },
            signal,
            emit
          )
          // The prompt occupies one slot. Counting it twice would trigger spurious Agent compaction.
          answer.usage.outputTokens += result.usage.outputTokens
          return answer
        }
      }
      if (calls.size)
        result.toolCalls = [...calls.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, call]) => ({
            name: call.name,
            params: JSON.parse(call.args || '{}')
          }))
      return result
    }
    const chunk: ChatChunk = JSON.parse(data)
    if (chunk.error) throw new Error(chunk.error.message)
    if (chunk.prompt_progress) {
      const { processed, total } = chunk.prompt_progress
      if (Number.isFinite(total) && total > 0 && Number.isFinite(processed) && processed >= 0 && processed <= total) {
        emit({ type: 'prefill', percent: Math.floor((100 * processed) / total) })
      }
    }
    if (chunk.usage)
      result.usage = { inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens }
    const choice = chunk.choices?.[0]
    if (!choice?.delta) continue
    const { content, reasoning_content, tool_calls } = choice.delta
    if (reasoning_content && input.thinking) {
      hasReasoning = true
      emit({ type: 'reasoning', delta: reasoning_content })
    }
    if (content) {
      hasAnswer ||= content.trim().length > 0
      emit({ type: 'text', delta: content })
    }
    for (const part of tool_calls ?? []) {
      const call = calls.get(part.index) ?? { name: '', args: '' }
      call.name += part.function?.name ?? ''
      call.args += part.function?.arguments ?? ''
      calls.set(part.index, call)
    }
    if (choice.finish_reason === 'tool_calls') result.finishReason = 'tool-calls'
    else if (choice.finish_reason === 'stop' || choice.finish_reason === 'length')
      result.finishReason = choice.finish_reason
  }
  throw new Error('Local multimodal runtime disconnected before completing the response')
}
