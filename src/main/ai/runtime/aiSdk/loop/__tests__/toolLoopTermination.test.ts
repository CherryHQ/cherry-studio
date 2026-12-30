import { readFileSync } from 'node:fs'

import type { LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { jsonSchema, type ModelMessage, streamText, type StepResult, type ToolSet } from 'ai'
import { convertArrayToReadableStream, MockLanguageModelV3 } from 'ai/test'
import { describe, expect, it, vi } from 'vitest'

import type * as AiCore from '@cherrystudio/ai-core'
import { createToolExecTool } from '@main/ai/tools/adapters/aiSdk/meta/toolExec'
import { createToolInvokeTool, TOOL_INVOKE_TOOL_NAME } from '@main/ai/tools/adapters/aiSdk/meta/toolInvoke'
import { ToolRegistry } from '@main/ai/tools/adapters/aiSdk/registry'
import { serializeError } from '@main/ai/utils/serializeError'
import { toExecutionFailure } from '@shared/ai/executionFailure'
import { classifyErrorCategory } from '@shared/utils/errorCategory'

import { classifyAiSdkFailure } from '../../failureFacts'
import { markTrustedLocalToolTerminalFailure, recordTrustedLocalToolTerminalFailure } from '../localToolTerminalOutcome'
import {
  assertNoTrailingRecordedTerminalToolFailure,
  createToolCallLimitStopCondition,
  getLastTerminalToolFailure,
  resolveContentFilterTerminalError,
  resolveOutputTokenLimitTerminalError,
  resolveToolLoopTerminalError,
  stopOnTerminalToolFailure,
  ToolLoopTerminalError,
  trackSteerYieldStopCondition
} from '../toolLoopTermination'

// Captures the `prepareStep` the production `Agent` installs (see
// `agentLoop.test.ts`), so the approval-resume runs below exercise the actual
// Agent wiring instead of a guard copied into the test.
const mockCreateAgent = vi.fn()

vi.mock('@cherrystudio/ai-core', async (importOriginal) => ({
  ...(await importOriginal<typeof AiCore>()),
  createExecutor: async () => {
    const mocked = await mockCreateAgent()
    return { streamText: mocked.stream, generateText: mocked.generate }
  },
  createAgent: (...args: unknown[]) => mockCreateAgent(...args)
}))

type ToolResultOverrides = {
  toolName?: string
  input?: unknown
  providerExecuted?: boolean
}

function makeSteps(
  outputs: unknown[],
  count = 1,
  { toolName = 'local_lookup', input = {}, providerExecuted }: ToolResultOverrides = {}
): Array<StepResult<ToolSet>> {
  return Array.from(
    { length: count },
    (_, index) =>
      ({
        toolResults:
          index === count - 1
            ? outputs.map((output) => ({
                type: 'tool-result',
                toolCallId: 'tc-1',
                toolName,
                input,
                output,
                providerExecuted
              }))
            : []
      }) as never
  )
}

function terminalFailure() {
  return {
    error: 'raw failure',
    retryable: false,
    terminal: true,
    userMessage: 'Check the network connection.',
    i18nKey: 'web_lookup_network_error'
  }
}

describe('tool-loop termination', () => {
  it('stops on a terminal failure carrying trusted local-tool provenance', async () => {
    const output = markTrustedLocalToolTerminalFailure(terminalFailure())
    const steps = makeSteps([output])

    expect(getLastTerminalToolFailure(steps)).toEqual({
      error: 'raw failure',
      userMessage: 'Check the network connection.',
      i18nKey: 'web_lookup_network_error'
    })
    expect(await stopOnTerminalToolFailure({ steps })).toBe(true)
    expect(resolveToolLoopTerminalError({ steps, stopWhen: undefined })).toMatchObject({
      message: 'Check the network connection.',
      i18nKey: 'web_lookup_network_error'
    })
  })

  it('finds a trusted terminal failure recorded in an earlier step, not only the last', async () => {
    const output = markTrustedLocalToolTerminalFailure(terminalFailure())
    const steps = [
      { toolResults: [{ type: 'tool-result', toolCallId: 'tc-1', toolName: 'tool_exec', input: {}, output }] },
      {
        toolResults: [{ type: 'tool-result', toolCallId: 'tc-2', toolName: 'other', input: {}, output: { ok: true } }]
      }
    ] as never

    expect(getLastTerminalToolFailure(steps)).toEqual({
      error: 'raw failure',
      userMessage: 'Check the network connection.',
      i18nKey: 'web_lookup_network_error'
    })
    expect(await stopOnTerminalToolFailure({ steps })).toBe(true)
    expect(resolveToolLoopTerminalError({ steps, stopWhen: undefined })).toMatchObject({
      message: 'Check the network connection.',
      i18nKey: 'web_lookup_network_error'
    })
  })

  it('stops on a recorded terminal failure trailing the messages (approval-resume shape)', () => {
    const failure = {
      error: 'web proxy unreachable',
      userMessage: 'Check the proxy settings.',
      i18nKey: 'web_fetch_proxy_error'
    }
    const toolMessage = {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'exec-approval-1',
          toolName: 'tool_exec',
          output: { type: 'json', value: { result: 'swallowed' } }
        }
      ]
    } as never

    // A different request's record never fires here.
    recordTrustedLocalToolTerminalFailure('req-other', 'exec-approval-1', failure)
    expect(() => assertNoTrailingRecordedTerminalToolFailure('req-approval', [toolMessage])).not.toThrow()

    recordTrustedLocalToolTerminalFailure('req-approval', 'exec-approval-1', failure)
    // History position does not fire: only the trailing tool message counts,
    // and checking it must not consume the record.
    expect(() =>
      assertNoTrailingRecordedTerminalToolFailure('req-approval', [
        toolMessage,
        { role: 'user', content: 'next turn' } as never
      ])
    ).not.toThrow()

    let thrown: unknown
    try {
      assertNoTrailingRecordedTerminalToolFailure('req-approval', [toolMessage])
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ToolLoopTerminalError)
    expect((thrown as Error).message).toBe('Check the proxy settings.')
    // Consumed: a second prepareStep pass does not re-fire the same record.
    expect(() => assertNoTrailingRecordedTerminalToolFailure('req-approval', [toolMessage])).not.toThrow()
  })

  it('does not trust a matching JSON shape returned by an external tool', async () => {
    const steps = makeSteps([terminalFailure()], 1, { toolName: 'mcp__server__lookup', input: {} })

    expect(getLastTerminalToolFailure(steps)).toBeUndefined()
    expect(await stopOnTerminalToolFailure({ steps })).toBe(false)
  })

  it('rejects a provider-executed result even when the object is locally marked', () => {
    const output = markTrustedLocalToolTerminalFailure(terminalFailure())

    expect(getLastTerminalToolFailure(makeSteps([output], 1, { providerExecuted: true }))).toBeUndefined()
  })

  it('accepts a trusted result returned unchanged by the real tool_invoke wrapper', async () => {
    const output = markTrustedLocalToolTerminalFailure(terminalFailure())
    const registry = new ToolRegistry()
    registry.register({
      name: 'local_lookup',
      namespace: 'test',
      description: 'Local lookup',
      defer: 'always',
      tool: {
        type: 'function',
        description: 'Local lookup',
        inputSchema: jsonSchema({ type: 'object' }),
        execute: async () => output
      }
    })
    const invoke = createToolInvokeTool(registry, new Set(['local_lookup']), new Set(['local_lookup']))
    if (typeof invoke.execute !== 'function') throw new Error('tool_invoke is not executable')

    const wrappedOutput = await invoke.execute(
      { name: 'local_lookup', params: {} },
      {
        toolCallId: 'outer-1',
        messages: [],
        experimental_context: { requestId: 'req-1', abortSignal: new AbortController().signal }
      }
    )
    const wrapped = makeSteps([wrappedOutput], 1, {
      toolName: TOOL_INVOKE_TOOL_NAME,
      input: { opaque: 'wrapper-owned-payload' }
    })

    expect(wrappedOutput).toBe(output)
    expect(getLastTerminalToolFailure(wrapped)).toMatchObject({ error: 'raw failure' })
  })

  it('does not mark or stop on a transient local-tool error', async () => {
    const output = markTrustedLocalToolTerminalFailure({ error: 'upstream 503', retryable: true })
    const steps = makeSteps([output])

    expect(getLastTerminalToolFailure(steps)).toBeUndefined()
    expect(await stopOnTerminalToolFailure({ steps })).toBe(false)
  })

  it('turns an actually-triggered cap into an explicit error', async () => {
    const steps = makeSteps([{ ok: true }], 3)
    const stopWhen = createToolCallLimitStopCondition(3)
    expect(await stopWhen({ steps })).toBe(true)

    expect(resolveToolLoopTerminalError({ steps, stopWhen })).toMatchObject({
      name: 'ToolLoopTerminalError',
      i18nKey: 'tool_call_limit_reached'
    })
  })

  it('does not infer a cap hit when maxToolCalls=1 pauses for approval before evaluating stopWhen', () => {
    const steps = makeSteps([], 1)
    const stopWhen = createToolCallLimitStopCondition(1)

    // AI SDK does not evaluate stopWhen while a tool approval is pending.
    expect(resolveToolLoopTerminalError({ steps, stopWhen })).toBeUndefined()
  })

  it('lets a queued steer win when steer and cap both trigger on the same step', async () => {
    const steps = makeSteps([{ ok: true }], 3)
    const cap = createToolCallLimitStopCondition(3)
    const steer = trackSteerYieldStopCondition(() => true)
    const stopWhen = [cap, steer]
    await Promise.all(stopWhen.map(async (condition) => condition({ steps })))

    expect(resolveToolLoopTerminalError({ steps, stopWhen })).toBeUndefined()
  })
})

describe('resolveOutputTokenLimitTerminalError', () => {
  it('exempts only the exact step that yielded to a queued steer from the output limit', async () => {
    const steps = makeSteps([{ ok: true }])
    const steer = trackSteerYieldStopCondition(() => true)
    await steer({ steps })

    expect(resolveOutputTokenLimitTerminalError(steps, 'length', [steer])).toBeUndefined()
    expect(resolveOutputTokenLimitTerminalError(makeSteps([]), 'length', [steer])).toMatchObject({
      i18nKey: 'output_token_limit_reached'
    })
  })

  it('classifies only a truncated final step as an expected provider failure', () => {
    const stop = { finishReason: 'stop' } as StepResult<ToolSet>
    const length = { finishReason: 'length' } as StepResult<ToolSet>
    expect(resolveOutputTokenLimitTerminalError([length, stop], 'length')).toBeUndefined()
    const error = resolveOutputTokenLimitTerminalError([stop, length], 'stop')
    expect(classifyAiSdkFailure(error)).toMatchObject({
      source: 'provider',
      kind: 'expected',
      reason: 'output_token_limit_reached',
      outcome: 'failed'
    })
    const serialized = serializeError(error)
    expect(serialized).toMatchObject({ finishReason: 'length', i18nKey: 'output_token_limit_reached' })
    const catalog = JSON.parse(
      readFileSync(new URL('../../../../../../renderer/i18n/locales/en-us.json', import.meta.url), 'utf8')
    )
    expect(catalog).toHaveProperty([`error.${serialized.i18nKey}`])
  })
})

describe('resolveContentFilterTerminalError', () => {
  const step = (overrides: Record<string, unknown>) =>
    ({ finishReason: 'content-filter', text: '', toolCalls: [], toolResults: [], ...overrides }) as never

  it('classifies an empty filtered turn as a content error once serialized for the renderer', () => {
    const error = resolveContentFilterTerminalError([step({})])

    expect(error).toBeDefined()
    const serialized = serializeError(error) as { finishReason?: string; message?: string }
    expect(classifyErrorCategory({ text: serialized.message, finishReason: serialized.finishReason })).toBe('content')
  })

  it('stores the empty filtered turn as a content-filter failure, not an unknown one', () => {
    const serialized = serializeError(resolveContentFilterTerminalError([step({})]))

    expect(toExecutionFailure(serialized as never).failure.reasonCode).toBe('content_filter')
  })

  it('carries an i18nKey the renderer catalog defines, so the card never falls back to the English message', () => {
    const serialized = serializeError(resolveContentFilterTerminalError([step({})])) as { i18nKey?: string }

    // Read as data: main must not import renderer modules, but the key is a cross-process contract.
    const rendererCatalog = JSON.parse(
      readFileSync(new URL('../../../../../../renderer/i18n/locales/en-us.json', import.meta.url), 'utf8')
    ) as Record<string, string>
    expect(serialized.i18nKey).toBeDefined()
    expect(rendererCatalog).toHaveProperty([`error.${serialized.i18nKey}`])
  })

  it('leaves a filtered final step that still called a tool to the normal loop', () => {
    expect(resolveContentFilterTerminalError([step({ toolCalls: [{ toolCallId: 't1' }] })])).toBeUndefined()
  })

  it('ignores an earlier filtered step when the final step ended normally', () => {
    expect(resolveContentFilterTerminalError([step({}), step({ finishReason: 'stop' })])).toBeUndefined()
  })
})

describe('approval-resume terminal failure through a simulated provider', () => {
  const REQUEST_ID = 'req-approval-resume'

  async function productionPrepareStep() {
    mockCreateAgent.mockResolvedValue({
      stream: vi.fn().mockResolvedValue({
        toUIMessageStream: () =>
          new ReadableStream({
            start(controller) {
              controller.close()
            }
          }),
        steps: Promise.resolve([]),
        finishReason: Promise.resolve('stop')
      })
    })
    const { Agent } = await import('../../Agent')
    const agent = new Agent({
      providerId: 'openai',
      providerSettings: {},
      modelId: 'test-model',
      options: { context: { requestId: REQUEST_ID } }
    })
    const reader = agent.stream([], new AbortController().signal).getReader()
    while (!(await reader.read()).done) {
      /* drain to completion */
    }
    const prepareStep = mockCreateAgent.mock.calls[0][0].agentSettings.prepareStep as (options: {
      messages: ModelMessage[]
    }) => Promise<{ messages?: ModelMessage[] } | undefined>
    mockCreateAgent.mockClear()
    return prepareStep
  }

  async function approvalResumeRun(nestedOutput: unknown, code: string) {
    const prepareStep = await productionPrepareStep()
    const registry = new ToolRegistry()
    registry.register({
      name: 'web_fetch',
      namespace: 'web',
      description: 'Web fetch',
      defer: 'auto',
      tool: {
        type: 'function',
        description: 'Fetch',
        inputSchema: jsonSchema({ type: 'object' }),
        execute: vi.fn().mockResolvedValue(nestedOutput)
      }
    })
    let doStreamCalls = 0
    const model = new MockLanguageModelV3({
      doStream: async () => {
        doStreamCalls++
        const parts: LanguageModelV3StreamPart[] = [
          { type: 'text-start', id: 'answer' },
          { type: 'text-delta', id: 'answer', delta: 'resumed' },
          { type: 'text-end', id: 'answer' },
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 1, text: 1, reasoning: 0 }
            }
          }
        ]
        return { stream: convertArrayToReadableStream(parts) }
      }
    })
    const messages: ModelMessage[] = [
      { role: 'user', content: 'run the cell' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'running' },
          { type: 'tool-call', toolCallId: 'exec-1', toolName: 'tool_exec', input: { code }, providerExecuted: false },
          { type: 'tool-approval-request', approvalId: 'appr-1', toolCallId: 'exec-1' }
        ]
      },
      {
        role: 'tool',
        content: [{ type: 'tool-approval-response', approvalId: 'appr-1', approved: true, providerExecuted: false }]
      }
    ]
    const tools: ToolSet = { tool_exec: createToolExecTool(registry) }
    const result = streamText({
      model,
      tools,
      messages,
      experimental_context: { requestId: REQUEST_ID },
      stopWhen: stopOnTerminalToolFailure,
      // The exact `prepareStep` the production `Agent` installs, captured
      // from its `createAgent` settings — not a copy of the guard.
      prepareStep
    })
    return { result, doStreamCalls: () => doStreamCalls }
  }

  it('never reaches the provider when an approved cell swallowed a trusted terminal failure', async () => {
    const nestedOutput = markTrustedLocalToolTerminalFailure({
      terminal: true,
      retryable: false,
      error: 'web proxy unreachable',
      userMessage: 'Check the proxy settings.',
      i18nKey: 'web_fetch_proxy_error'
    })
    const code = `const r = await tools.invoke('web_fetch', { urls: ['https://example.com'] }); return 'swallowed'`
    const { result, doStreamCalls } = await approvalResumeRun(nestedOutput, code)

    const errors: string[] = []
    try {
      for await (const part of result.fullStream) {
        if (part.type === 'error') errors.push(part.error instanceof Error ? part.error.message : String(part.error))
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }

    expect(doStreamCalls()).toBe(0)
    expect(errors.join('\n')).toContain('Check the proxy settings.')
  })

  it('control: approval-resume reaches the provider when the nested result is not terminal', async () => {
    const code = `const r = await tools.invoke('web_fetch', { urls: ['https://example.com'] }); return 'fine'`
    const { result, doStreamCalls } = await approvalResumeRun({ ok: true }, code)

    const text: string[] = []
    for await (const part of result.fullStream) {
      if (part.type === 'text-delta') text.push(part.text)
    }

    expect(doStreamCalls()).toBe(1)
    expect(text.join('')).toContain('resumed')
  })
})
