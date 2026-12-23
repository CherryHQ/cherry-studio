import { readFileSync } from 'node:fs'

import { jsonSchema, type StepResult, type ToolSet } from 'ai'
import { describe, expect, it } from 'vitest'

import { createToolInvokeTool, TOOL_INVOKE_TOOL_NAME } from '@main/ai/tools/adapters/aiSdk/meta/toolInvoke'
import { ToolRegistry } from '@main/ai/tools/adapters/aiSdk/registry'
import { serializeError } from '@main/ai/utils/serializeError'
import { toExecutionFailure } from '@shared/ai/executionFailure'
import { classifyErrorCategory } from '@shared/utils/errorCategory'

import { classifyAiSdkFailure } from '../../failureFacts'
import { markTrustedLocalToolTerminalFailure } from '../localToolTerminalOutcome'
import {
  createTokenBudgetStopCondition,
  createToolCallLimitStopCondition,
  getLastTerminalToolFailure,
  resolveContentFilterTerminalError,
  resolveOutputTokenLimitTerminalError,
  resolveToolLoopTerminalError,
  stopOnTerminalToolFailure,
  trackSteerYieldStopCondition
} from '../toolLoopTermination'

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

  it('trips the per-task token budget on cumulative usage', async () => {
    const steps = [
      { usage: { inputTokens: 60, outputTokens: 40, totalTokens: 100 }, toolResults: [] },
      { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, toolResults: [] }
    ] as never
    const stopWhen = createTokenBudgetStopCondition(100)
    expect(stopWhen).toBeDefined()
    expect(await stopWhen!({ steps })).toBe(true)
    expect(resolveToolLoopTerminalError({ steps, stopWhen })).toMatchObject({
      name: 'ToolLoopTerminalError',
      i18nKey: 'task_token_budget_reached'
    })
  })

  it('ignores unlimited or zero token budgets', async () => {
    expect(createTokenBudgetStopCondition(undefined)).toBeUndefined()
    expect(createTokenBudgetStopCondition(0)).toBeUndefined()
  })

  it('carries prior-stream usage across approval boundaries', async () => {
    const resumedSteps = [{ usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, toolResults: [] }] as never
    // 90 tokens recorded before the approval pause + 15 in the resumed stream.
    const stopWhen = createTokenBudgetStopCondition(100, 90)
    expect(stopWhen).toBeDefined()
    expect(await stopWhen!({ steps: resumedSteps })).toBe(true)
    expect(resolveToolLoopTerminalError({ steps: resumedSteps, stopWhen })).toMatchObject({
      name: 'ToolLoopTerminalError',
      i18nKey: 'task_token_budget_reached'
    })
  })

  it('trips immediately when prior usage already exhausted the budget', async () => {
    const stopWhen = createTokenBudgetStopCondition(100, 100)
    expect(await stopWhen!({ steps: [] })).toBe(true)
  })

  it('treats invalid prior usage as zero', async () => {
    const steps = [{ usage: { totalTokens: 15 }, toolResults: [] }] as never
    expect(await createTokenBudgetStopCondition(100, Number.NaN)!({ steps })).toBe(false)
    expect(await createTokenBudgetStopCondition(100, -50)!({ steps })).toBe(false)
  })

  it('errors when a final text response pushes usage over budget without a stopWhen evaluation', async () => {
    // A final response with no tool calls ends the turn, so the SDK never
    // evaluates the predicate on the over-budget usage it reports.
    const steps = [{ usage: { inputTokens: 900, outputTokens: 600, totalTokens: 1500 }, toolResults: [] }] as never
    const stopWhen = createTokenBudgetStopCondition(1000)

    expect(resolveToolLoopTerminalError({ steps, stopWhen })).toMatchObject({
      name: 'ToolLoopTerminalError',
      i18nKey: 'task_token_budget_reached'
    })
  })

  it('does not infer an over-budget final step when usage stays under the cap', async () => {
    const steps = [{ usage: { inputTokens: 60, outputTokens: 40, totalTokens: 100 }, toolResults: [] }] as never
    const stopWhen = createTokenBudgetStopCondition(1000)

    expect(resolveToolLoopTerminalError({ steps, stopWhen })).toBeUndefined()
  })

  it('charges auxiliary (compression/repair) tokens the steps never report', async () => {
    const steps = [{ usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 }, toolResults: [] }] as never
    const auxiliary = { totalTokens: 0 }
    const stopWhen = createTokenBudgetStopCondition(100, 0, auxiliary)
    expect(stopWhen).toBeDefined()
    // 50 step tokens alone stay under the cap.
    expect(await stopWhen!({ steps })).toBe(false)

    // A mid-loop compaction bills 60 more outside the steps.
    auxiliary.totalTokens += 60
    expect(await stopWhen!({ steps })).toBe(true)
    expect(resolveToolLoopTerminalError({ steps, stopWhen })).toMatchObject({
      name: 'ToolLoopTerminalError',
      i18nKey: 'task_token_budget_reached'
    })
  })

  it('does not double-count auxiliary charges already included in a fallback seed', async () => {
    const steps = [{ usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 }, toolResults: [] }] as never
    // Fallback build at activation: the persisted projection (seed 600) already
    // includes 200 auxiliary tokens billed by the primary; the shared counter
    // reads 200 at build time and 250 after one more fallback repair.
    const auxiliary = { totalTokens: 200 }
    const stopWhen = createTokenBudgetStopCondition(1000, 600, auxiliary, 200)
    expect(stopWhen).toBeDefined()
    // 600 seed + 50 steps + (250 - 200) post-activation auxiliary = 700 < 1000.
    auxiliary.totalTokens = 250
    expect(await stopWhen!({ steps })).toBe(false)
    expect(resolveToolLoopTerminalError({ steps, stopWhen })).toBeUndefined()

    // Post-activation auxiliary growth of 300 more reaches the cap exactly:
    // 600 + 50 + (550 - 200) = 1000. Without the baseline the pre-activation
    // 200 would be counted twice and the condition would trip 200 tokens early.
    auxiliary.totalTokens = 550
    expect(await stopWhen!({ steps })).toBe(true)
    expect(resolveToolLoopTerminalError({ steps, stopWhen })).toMatchObject({
      name: 'ToolLoopTerminalError',
      i18nKey: 'task_token_budget_reached'
    })
  })

  it('errors on an over-budget final response when only auxiliary tokens push it over', async () => {
    // No tool call: the predicate never evaluates on the final text step, so
    // the terminal classifier must add the live auxiliary counter itself.
    const steps = [{ usage: { inputTokens: 400, outputTokens: 100, totalTokens: 500 }, toolResults: [] }] as never
    const auxiliary = { totalTokens: 600 }
    const stopWhen = createTokenBudgetStopCondition(1000, 0, auxiliary)

    expect(resolveToolLoopTerminalError({ steps, stopWhen })).toMatchObject({
      name: 'ToolLoopTerminalError',
      i18nKey: 'task_token_budget_reached'
    })
  })

  it('keeps the steer win when the final step also exceeds the token budget', async () => {
    const steps = [{ usage: { inputTokens: 900, outputTokens: 600, totalTokens: 1500 }, toolResults: [] }] as never
    const budget = createTokenBudgetStopCondition(1000)
    const steer = trackSteerYieldStopCondition(() => true)
    const stopWhen = [budget!, steer]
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
