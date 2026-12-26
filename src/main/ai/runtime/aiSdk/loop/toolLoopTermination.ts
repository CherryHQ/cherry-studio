import {
  type FinishReason,
  type ModelMessage,
  stepCountIs,
  type StepResult,
  type StopCondition,
  type ToolSet
} from 'ai'

import {
  consumeRecordedTrustedLocalToolTerminalFailure,
  getTrustedLocalToolTerminalFailure,
  type TerminalToolFailure
} from './localToolTerminalOutcome'

export type { TerminalToolFailure } from './localToolTerminalOutcome'

type ToolLoopStopWhen = StopCondition<ToolSet> | Array<StopCondition<ToolSet>> | undefined

type ToolLoopTerminationInput = {
  steps: Array<StepResult<ToolSet>>
  stopWhen: ToolLoopStopWhen
}

type TrackedStopReason = 'steer-yield' | 'tool-call-limit'

type TrackedStopState = {
  reason: TrackedStopReason
  /** The exact SDK step on which this condition returned true. */
  step: StepResult<ToolSet> | undefined
}

const trackedStopConditions = new WeakMap<StopCondition<ToolSet>, TrackedStopState>()

const CONTENT_FILTER_MESSAGE =
  "The provider's content filter blocked this response before any output. Rephrase the message or switch models."

const TOOL_CALL_LIMIT_MESSAGE =
  'The assistant reached the tool-call limit before producing a final answer. Raise "Max tool call rounds" in the assistant settings, or reduce the task scope.'

function trackStopCondition(reason: TrackedStopReason, condition: StopCondition<ToolSet>): StopCondition<ToolSet> {
  const state: TrackedStopState = { reason, step: undefined }
  const tracked: StopCondition<ToolSet> = async ({ steps }) => {
    const shouldStop = await condition({ steps })
    state.step = shouldStop ? steps.at(-1) : undefined
    return shouldStop
  }
  trackedStopConditions.set(tracked, state)
  return tracked
}

/** The cap is an outcome reported by this condition, not inferred later from the result shape. */
export function createToolCallLimitStopCondition(toolCallLimit: number): StopCondition<ToolSet> {
  return trackStopCondition('tool-call-limit', stepCountIs(toolCallLimit))
}

/** Record a clean steer yield so it can take precedence if the cap also fires on the same step. */
export function trackSteerYieldStopCondition(condition: StopCondition<ToolSet>): StopCondition<ToolSet> {
  return trackStopCondition('steer-yield', condition)
}

function wasStopReasonTriggered(
  stopWhen: ToolLoopStopWhen,
  reason: TrackedStopReason,
  steps: Array<StepResult<ToolSet>>
): boolean {
  const finalStep = steps.at(-1)
  if (!finalStep || !stopWhen) return false

  const conditions = Array.isArray(stopWhen) ? stopWhen : [stopWhen]
  return conditions.some((condition) => {
    const state = trackedStopConditions.get(condition)
    return state?.reason === reason && state.step === finalStep
  })
}

/**
 * The most recent trusted terminal failure across every recorded step.
 * Scanning only the last step misses failures whose step is followed by
 * another provider step — exactly what an approval-resumed execution
 * produces when the SDK records its tool calls ahead of the next model
 * step. A terminal failure in any step ends the turn.
 */
export function getLastTerminalToolFailure(steps: Array<StepResult<ToolSet>>): TerminalToolFailure | undefined {
  for (let index = steps.length - 1; index >= 0; index--) {
    for (const result of steps[index].toolResults) {
      if (result.providerExecuted) continue
      const failure = getTrustedLocalToolTerminalFailure(result.output)
      if (failure) return failure
    }
  }

  return undefined
}

/**
 * Terminal failure recorded during this request for a tool result in the
 * trailing tool message. Approval-resumed executions land there (initial
 * response messages) without ever becoming a recorded step, so neither the
 * stop condition nor the post-stream step scan can see them; `prepareStep`
 * receives those exact messages before the next provider call and is the
 * only hook that can still stop the loop in time. Only the trailing
 * message is consulted: history tool results sit earlier and belong to
 * prior requests (records are request-scoped regardless).
 */
export function getTrailingRecordedTerminalToolFailure(
  requestId: string | undefined,
  messages: readonly ModelMessage[]
): TerminalToolFailure | undefined {
  if (!requestId) return undefined
  const last = messages.at(-1)
  if (!last || last.role !== 'tool' || typeof last.content === 'string') return undefined
  for (const part of last.content) {
    if (part.type !== 'tool-result') continue
    const failure = consumeRecordedTrustedLocalToolTerminalFailure(requestId, part.toolCallId)
    if (failure) return failure
  }
  return undefined
}

/** Throw the terminal error when a recorded failure trails the current messages. */
export function assertNoTrailingRecordedTerminalToolFailure(
  requestId: string | undefined,
  messages: readonly ModelMessage[]
): void {
  const failure = getTrailingRecordedTerminalToolFailure(requestId, messages)
  if (failure) throw new ToolLoopTerminalError(failure.userMessage ?? failure.error, failure.i18nKey)
}

/** Stop at the step boundary immediately after a trusted local tool reports a terminal failure. */
export const stopOnTerminalToolFailure: StopCondition<ToolSet> = ({ steps }) =>
  getLastTerminalToolFailure(steps) !== undefined

export class ToolLoopTerminalError extends Error {
  constructor(
    message: string,
    public readonly i18nKey?: string
  ) {
    super(message)
    this.name = 'ToolLoopTerminalError'
  }
}

/** Convert a trusted terminal tool stop or an actually-triggered cap into an application error. */
export function resolveToolLoopTerminalError({
  steps,
  stopWhen
}: ToolLoopTerminationInput): ToolLoopTerminalError | undefined {
  const terminalFailure = getLastTerminalToolFailure(steps)
  if (terminalFailure) {
    return new ToolLoopTerminalError(terminalFailure.userMessage ?? terminalFailure.error, terminalFailure.i18nKey)
  }

  // AI SDK evaluates all stop conditions with Promise.all. A queued steer is a deliberate clean
  // boundary and therefore wins when it becomes true on the same step as the hard cap.
  if (wasStopReasonTriggered(stopWhen, 'steer-yield', steps)) return undefined

  if (wasStopReasonTriggered(stopWhen, 'tool-call-limit', steps)) {
    return new ToolLoopTerminalError(TOOL_CALL_LIMIT_MESSAGE, 'tool_call_limit_reached')
  }

  return undefined
}

/** A provider content filter that ended the turn; `finishReason` classifies it, `i18nKey` localizes it. */
export class ContentFilterTerminalError extends Error {
  readonly finishReason = 'content-filter'
  readonly i18nKey = 'content_filtered'

  constructor() {
    super(CONTENT_FILTER_MESSAGE)
    this.name = 'ContentFilterTerminalError'
  }
}

/** A filtered final step with no text or tool call would otherwise persist as an empty success. */
export function resolveContentFilterTerminalError(
  steps: Array<StepResult<ToolSet>>
): ContentFilterTerminalError | undefined {
  const lastStep = steps.at(-1)
  if (lastStep?.finishReason !== 'content-filter') return undefined
  if (lastStep.text.trim() || lastStep.toolCalls.length > 0) return undefined
  return new ContentFilterTerminalError()
}

export class OutputTokenLimitTerminalError extends Error {
  readonly finishReason = 'length'
  readonly i18nKey = 'output_token_limit_reached'

  constructor() {
    super('The response stopped at the output token limit before finishing. Reasoning also counts toward this limit.')
    this.name = 'OutputTokenLimitTerminalError'
  }
}

export function resolveOutputTokenLimitTerminalError(
  steps: Array<StepResult<ToolSet>>,
  finishReason?: FinishReason,
  stopWhen?: ToolLoopStopWhen
): OutputTokenLimitTerminalError | undefined {
  if ((steps.at(-1)?.finishReason ?? finishReason) !== 'length') return undefined
  if (wasStopReasonTriggered(stopWhen, 'steer-yield', steps)) return undefined
  return new OutputTokenLimitTerminalError()
}
