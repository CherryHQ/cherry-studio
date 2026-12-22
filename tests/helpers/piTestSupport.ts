import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  type Api,
  type AssistantMessage,
  calculateCost,
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  getCurrentSystemPrompt,
  getCurrentTools,
  InMemoryCredentialStore,
  type JsonObject,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type StreamFunction,
  type Tool,
  type ToolCall,
  type TranscriptContext
} from '@earendil-works/pi-ai'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { onTestFinished } from 'vitest'

import type { DurableThreadHost } from '@cherrystudio/agent-runtime-pi-durable'

import { gateHandlers } from '../../packages/agent-runtime-pi-durable/src/behavior/orchestration/gate'
import { createFakeHarness } from '../../packages/agent-runtime-pi-durable/tests/fake/fakeHarness'
import { createScriptedHost } from '../../packages/agent-runtime-pi-durable/tests/fake/scriptedHost'

export { callKeyOf } from '../../packages/agent-runtime-pi-durable/src/behavior/core/facts'
export { encodeEntry } from '../../packages/agent-runtime-pi-durable/src/behavior/core/entryCodec'

export type AgentRuntimeModel = Model<Api>

export type ModelCall = TranscriptContext &
  SimpleStreamOptions & { model: AgentRuntimeModel; tools: Tool[]; systemPrompt: string }
export type TestStream = StreamFunction<string, SimpleStreamOptions>

export const MODEL: AgentRuntimeModel = {
  id: 'test-model',
  provider: 'test',
  api: 'test',
  baseUrl: 'https://fixture.invalid',
  name: 'Test model',
  reasoning: true,
  input: ['text', 'image'],
  contextWindow: 32_000,
  maxTokens: 4_096,
  cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 }
}

export const messageText = (message: Message) =>
  typeof message.content === 'string'
    ? message.content
    : message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')

export function assistantReply(
  content: string | AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'] = 'stop',
  input = 10,
  output = 5
): AssistantMessage {
  return {
    ...fauxAssistantMessage(content, { stopReason }),
    usage: {
      input,
      output,
      cacheRead: stopReason === 'error' ? 0 : 2,
      cacheWrite: 0,
      totalTokens: input + output + (stopReason === 'error' ? 0 : 2),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    }
  }
}

/** Native scripted responses with fixed usage for budget and compaction assertions. */
export function respondingModel(
  respond: (call: ModelCall, index: number) => AssistantMessage | Promise<AssistantMessage>,
  delay = 0
) {
  const calls: ModelCall[] = []
  const model: TestStream = (model, context, options) => {
    const stream = createAssistantMessageEventStream()
    const call = {
      // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
      ...structuredClone(context),
      ...options,
      model,
      tools: getCurrentTools(context.messages),
      systemPrompt: getCurrentSystemPrompt(context.messages)
    }
    calls.push(call)
    const partial = { ...fauxAssistantMessage([]), api: model.api, provider: model.provider, model: model.id }
    let message = partial
    let abort!: () => void
    const aborted = new Promise<never>((_, reject) => {
      abort = () => reject(new Error('Request aborted'))
    })
    options?.signal?.addEventListener('abort', abort, { once: true })
    void (async () => {
      try {
        options?.signal?.throwIfAborted()
        // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
        message = structuredClone(await Promise.race([respond(call, calls.length), aborted]))
        Object.assign(message, { api: model.api, provider: model.provider, model: model.id })
        calculateCost(model, message.usage)
        stream.push({ type: 'start', partial })
        for (const part of message.content) {
          const index = partial.content.length
          if (part.type === 'text') {
            const text = { ...part, text: '' }
            partial.content.push(text)
            stream.push({ type: 'text_start', contentIndex: index, partial })
            for (const delta of delay ? (part.text.match(/[\s\S]{1,4}/g) ?? ['']) : [part.text]) {
              if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
              options?.signal?.throwIfAborted()
              text.text += delta
              stream.push({ type: 'text_delta', contentIndex: index, delta, partial })
            }
            stream.push({ type: 'text_end', contentIndex: index, content: part.text, partial })
          } else {
            partial.content.push(part)
          }
        }
        if (message.stopReason === 'error' || message.stopReason === 'aborted')
          stream.push({ type: 'error', reason: message.stopReason, error: message })
        else if (message.stopReason !== 'pending') stream.push({ type: 'done', reason: message.stopReason, message })
      } catch (error) {
        const stopReason = options?.signal?.aborted ? ('aborted' as const) : ('error' as const)
        message = {
          ...partial,
          stopReason,
          errorMessage: String(error)
        }
        stream.push({ type: 'error', reason: stopReason, error: message })
      } finally {
        options?.signal?.removeEventListener('abort', abort)
        stream.end(message)
      }
    })()
    return stream
  }
  return { model, calls }
}

export function scriptedModel(scripts: AssistantMessage[], delay?: number) {
  return respondingModel((_call, index) => scripts[Math.min(index - 1, scripts.length - 1)], delay)
}

export async function createTestBinding({
  stream,
  model = MODEL,
  signal
}: {
  stream: TestStream
  model?: AgentRuntimeModel
  signal?: AbortSignal
}) {
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false
  })
  modelRuntime.registerProvider(model.provider, {
    api: model.api,
    apiKey: 'fixture',
    baseUrl: model.baseUrl,
    models: [model],
    streamSimple: (model, context, options) =>
      stream(model, context, {
        ...options,
        signal: signal ? AbortSignal.any([...(options?.signal ? [options.signal] : []), signal]) : options?.signal
      })
  })
  return { modelRuntime, model: modelRuntime.getModel(model.provider, model.id)! }
}

export function tempDir(label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `agent-runtime-${label}-`))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

export function createTestBehavior(model: Pick<AgentRuntimeModel, 'provider' | 'id'> = MODEL) {
  const modelKey = `${model.provider}/${model.id}`
  return {
    host: createScriptedHost({
      settings: {
        goalDefaults: { maxGoalRounds: 3, maxGoalRoundsCeiling: 50, blockedAfter: 3 },
        autonomy: 'auto',
        permissionMode: 'auto',
        maxBackground: 4,
        offloadThreshold: 20_000
      },
      modelKeys: { parentModelKey: modelKey, defaultChildModelKey: modelKey }
    }),
    configureChild: () => ({})
  }
}

export function createPiTestGate(interactions: Pick<DurableThreadHost, 'questions' | 'approvals'>) {
  const { host } = createTestBehavior()
  return { fake: createFakeHarness(), gate: gateHandlers({ ...host, ...interactions }) }
}

export interface RoutedCall {
  /** Role of the last prompt message: `user` on a new request, `tool` after tool results. */
  lastRole: string
  /** Text of every user message in the prompt, joined. */
  userText: string
  /** Text of the last prompt message when it is a user message (a prompt or a notification). */
  lastText: string
  options: ModelCall
}

/** A final reply; `input` is its uncached input tokens (2 more are cached), `output` its output tokens. */
export const reply = (text: string, input = 10, output = 5): AssistantMessage =>
  assistantReply([{ type: 'text', text }], 'stop', input, output)

/**
 * A mock that answers each call with the script `route` picks for it, so a parent and its
 * subagents can share one model (and one port) the way they do in production. A route may wait
 * (on a {@link gate}) before it answers; an abort still ends the request.
 */
export function routedModel(route: (call: RoutedCall) => AssistantMessage | Promise<AssistantMessage>) {
  const calls: RoutedCall[] = []
  const native = respondingModel(async (options) => {
    const last = options.messages.at(-1)
    const call: RoutedCall = {
      lastRole: last?.role ?? '',
      userText: options.messages
        .filter((message) => message.role === 'user')
        .map(messageText)
        .join('\n'),
      lastText: last?.role === 'user' ? messageText(last) : '',
      options
    }
    calls.push(call)
    return route(call)
  })
  return { model: native.model, calls, requests: native.calls }
}

/** Holds the requests that `wait()` on it until `open()`; `reached` resolves once one waits. */
export function gate() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => (open = resolve))
  let arrive!: () => void
  const reached = new Promise<void>((resolve) => (arrive = resolve))
  return {
    open,
    reached,
    wait: <T>(value: T): Promise<T> => {
      arrive()
      return opened.then(() => value)
    }
  }
}

export const toolCallPart = (toolCallId: string, toolName: string, input: JsonObject = {}): ToolCall => ({
  type: 'toolCall',
  id: toolCallId,
  name: toolName,
  arguments: input
})

export const subagentCall = (
  toolCallId: string,
  input: { description: string; prompt: string; fork?: boolean; background?: boolean }
) => toolCallPart(toolCallId, 'subagent', input)
