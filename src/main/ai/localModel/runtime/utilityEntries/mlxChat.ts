import { createRequire } from 'node:module'
import path from 'node:path'

import type * as MlxCore from '@mlx-node/core'
import type { ChatMessage, ChatStreamChunk, Qwen35Model, Qwen3Tokenizer, ToolDefinition } from '@mlx-node/core'

import {
  LLM_CONTEXT_OVERFLOW,
  type LlmGenerateResult,
  type MlxGenerationRequest,
  type PrepareLlmLoad,
  type LlmWorkerGenerateEvent
} from '../../capabilities/llm/protocol'

let loaded: { dir: string; context: number; model: Qwen35Model; tokenizer: Qwen3Tokenizer } | undefined

export async function disposeMlx() {
  const previous = loaded
  loaded = undefined
  await previous?.model.dispose()
}

async function load(binding: string, dir: string, context: number, prepare: PrepareLlmLoad) {
  if (loaded?.dir === dir && loaded.context === context) return loaded
  await disposeMlx()
  await prepare()
  const native = createRequire(binding)(binding) as typeof MlxCore
  const tokenizer = await native.Qwen3Tokenizer.fromPretrained(path.join(dir, 'tokenizer.json'))
  const model = await native.Qwen35Model.load(dir, { maxContextTokens: context })
  loaded = { dir, context, model, tokenizer }
  return loaded
}

function chatMessages(input: MlxGenerationRequest): ChatMessage[] {
  const messages: ChatMessage[] = []
  for (const message of input.messages) {
    if (message.role === 'user' && message.parts) {
      const images: Uint8Array[] = []
      let content = ''
      for (const part of message.parts) {
        if (part.type === 'text') content += part.text
        else if (part.mediaType.startsWith('image/')) images.push(Buffer.from(part.base64, 'base64'))
        else throw new Error('This MLX model only supports text and image input')
      }
      messages.push({ role: 'user', content, images })
    } else if (message.role === 'assistant' && message.toolCalls?.length) {
      const turn = messages.length
      const toolCalls = message.toolCalls.map(({ name, params }, i) => ({
        id: `call_${turn}_${i}`,
        name,
        arguments: JSON.stringify(params)
      }))
      messages.push({ role: 'assistant', content: message.text, toolCalls })
      message.toolCalls.forEach(({ result }, i) => {
        messages.push({
          role: 'tool',
          toolCallId: toolCalls[i].id,
          content: typeof result === 'string' ? result : JSON.stringify(result)
        })
      })
    } else messages.push({ role: message.role, content: message.text })
  }
  return messages
}

export async function generateMlx(
  input: MlxGenerationRequest,
  signal: AbortSignal,
  emit: (event: LlmWorkerGenerateEvent) => void,
  prepare: PrepareLlmLoad
): Promise<LlmGenerateResult> {
  const messages = chatMessages(input)
  const tools: ToolDefinition[] | undefined = input.tools?.map(({ name, description, parameters }) => ({
    type: 'function',
    function: {
      name,
      description,
      parameters: {
        type: 'object',
        properties: JSON.stringify(parameters.properties ?? {}),
        required: parameters.required
      }
    }
  }))
  const { model, tokenizer } = await load(
    input.bindingPath,
    path.dirname(input.modelPath),
    input.runtime.maxContextSize,
    prepare
  )
  signal.throwIfAborted()
  const { effectiveWindowTokens: effectiveContextSize } = model.contextLimits()
  emit({ type: 'context_info', effectiveContextSize, backend: 'metal', slots: 1 })
  const prompt = await tokenizer.applyChatTemplate(messages, true, tools, input.thinking)
  const count = await model.expandedPromptTokenCount(prompt, messages)
  const limit = Math.min(input.maxInputTokens ?? effectiveContextSize, effectiveContextSize - 1)
  if (count > limit) {
    throw Object.assign(new Error(`Prompt contains ${count} tokens and exceeds the input limit of ${limit}`), {
      code: LLM_CONTEXT_OVERFLOW
    })
  }
  signal.throwIfAborted()
  const config = {
    ...input.runtime.sampling,
    ...input.sampling,
    tools,
    maxNewTokens: input.maxOutputTokens,
    reasoningEffort: input.thinking ? 'medium' : 'none',
    includeReasoning: input.thinking
  }
  const completion = Promise.withResolvers<ChatStreamChunk>()
  // Native deltas include tool XML. Only the final chunk contains parsed calls and clean text.
  let sent = 0
  let awaitingFinal = false
  const handle = await model.chatStreamSessionStart(messages, config, (error, chunk) => {
    if (error) return completion.reject(error)
    if (chunk.done) return completion.resolve(chunk)
    if (!chunk.text || signal.aborted) return
    if (chunk.isReasoning) return emit({ type: 'reasoning', delta: chunk.text })
    if (awaitingFinal) return
    const end = tools?.length ? chunk.text.indexOf('<') : -1
    awaitingFinal = end >= 0
    const delta = awaitingFinal ? chunk.text.slice(0, end) : chunk.text
    sent += delta.length
    if (delta) emit({ type: 'text', delta })
  })
  const cancel = () => handle.cancel()
  signal.addEventListener('abort', cancel, { once: true })
  try {
    if (signal.aborted) cancel()
    const final = await completion.promise
    signal.throwIfAborted()
    if (final.text.length > sent) emit({ type: 'text', delta: final.text.slice(sent) })
    const toolCalls = final.toolCalls
      ?.filter((call) => call.status === 'ok')
      .map((call) => ({ name: call.name, params: call.arguments }))
    return {
      finishReason: toolCalls?.length
        ? 'tool-calls'
        : final.finishReason === 'length'
          ? 'length'
          : final.finishReason === 'stop'
            ? 'stop'
            : 'other',
      ...(toolCalls?.length && { toolCalls }),
      usage: { inputTokens: final.promptTokens ?? count, outputTokens: final.numTokens ?? 0 },
      effectiveContextSize
    }
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}
