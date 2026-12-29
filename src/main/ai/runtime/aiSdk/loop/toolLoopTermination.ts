import { type FinishReason, stepCountIs, type StepResult, type StopCondition, type ToolSet } from 'ai'

import { getTrustedLocalToolTerminalFailure, type TerminalToolFailure } from './localToolTerminalOutcome'

export type { TerminalToolFailure } from './localToolTerminalOutcome'

type ToolLoopStopWhen = StopCondition<ToolSet> | Array<StopCondition<ToolSet>> | undefined

type ToolLoopTerminationInput = {
  steps: Array<StepResult<ToolSet>>
  stopWhen: ToolLoopStopWhen
}

type TrackedStopReason = 'steer-yield' | 'tool-call-limit' | 'token-budget'

type TrackedStopState = {
  reason: TrackedStopReason
  /** The exact SDK step on which this condition returned true. */
  step: StepResult<ToolSet> | undefined
  /**
   * Cap carried by a token-budget condition. Lets the terminal classifier
   * enforce the budget even when `stopWhen` never evaluated — a final text
   * response ends the turn without tool calls, so the predicate may never
   * have run on the over-budget usage it reports. `auxiliary` is read live:
   * compression / repair calls made during the stream land there, never in
   * the SDK `steps` the classifier receives.
   */
  tokenBudget?: {
    budgetTokens: number
    priorUsedTokens: number
    auxiliary?: TaskAuxiliaryTokenUsage
    /** Auxiliary snapshot already included in `priorUsedTokens` (fallback builds); live reads subtract it. */
    auxiliaryBaseline?: number
  }
}

/**
 * Live counter for billed model calls made during a stream whose usage never
 * appears in the AI SDK `steps` the budget stop evaluates: context-compaction
 * summarizations and tool-call repair generations. The same calls are
 * persisted as message usage rows, so approval-continuation seeding and the
 * per-call breakdown include them too; this counter keeps the in-loop cap
 * honest for the stream that is still running.
 */
export interface TaskAuxiliaryTokenUsage {
  totalTokens: number
}

export function readAuxiliaryTokens(auxiliary: TaskAuxiliaryTokenUsage | undefined): number {
  const total = auxiliary?.totalTokens
  return typeof total === 'number' && Number.isFinite(total) && total > 0 ? Math.floor(total) : 0
}

/**
 * Auxiliary tokens charged after a build-time snapshot. A lazily-built fallback
 * seeds its budget from the persisted projection at activation time, which
 * already includes every auxiliary charge persisted up to that moment, so its
 * live guards must count only the shared counter's growth beyond the snapshot
 * instead of double-counting the pre-activation charges.
 */
export function readAuxiliaryTokensBeyondBaseline(
  auxiliary: TaskAuxiliaryTokenUsage | undefined,
  baseline: number | undefined
): number {
  const total = readAuxiliaryTokens(auxiliary)
  const base = typeof baseline === 'number' && Number.isFinite(baseline) && baseline > 0 ? Math.floor(baseline) : 0
  return Math.max(0, total - base)
}

/**
 * Completed-step usage for the live loop a set of params builds belongs to,
 * shared across the primary build and its fallbacks (keyed by their shared
 * auxiliary counter). `prepareStep` updates it at every step boundary so
 * auxiliary-path guards (repair, overflow compaction) can charge completed
 * main steps without waiting for the next `stopWhen` evaluation.
 */
export interface TaskBudgetLiveState {
  stepsUsedTokens: number
}

const taskBudgetLiveStates = new WeakMap<TaskAuxiliaryTokenUsage, TaskBudgetLiveState>()

export function getTaskBudgetLiveState(
  auxiliary: TaskAuxiliaryTokenUsage | undefined
): TaskBudgetLiveState | undefined {
  if (!auxiliary) return undefined
  let state = taskBudgetLiveStates.get(auxiliary)
  if (!state) {
    state = { stepsUsedTokens: 0 }
    taskBudgetLiveStates.set(auxiliary, state)
  }
  return state
}

/** Add one auxiliary invocation's total tokens to the counter (invalid values ignored). */
export function addAuxiliaryTokenUsage(auxiliary: TaskAuxiliaryTokenUsage | undefined, totalTokens: number): void {
  if (!auxiliary) return
  if (typeof totalTokens !== 'number' || !Number.isFinite(totalTokens) || totalTokens <= 0) return
  auxiliary.totalTokens += Math.floor(totalTokens)
}

const trackedStopConditions = new WeakMap<StopCondition<ToolSet>, TrackedStopState>()

const CONTENT_FILTER_MESSAGE =
  "The provider's content filter blocked this response before any output. Rephrase the message or switch models."

const TOOL_CALL_LIMIT_MESSAGE =
  'The assistant reached the tool-call limit before producing a final answer. Raise "Max tool call rounds" in the assistant settings, or reduce the task scope.'

export const TASK_TOKEN_BUDGET_MESSAGE =
  'The assistant reached the per-task token budget before producing a final answer. Raise the task token budget in the assistant settings, or reduce the task scope.'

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

/**
 * Total billed tokens across completed SDK steps, in flat or V3-nested usage
 * shape. Mirrors the live step total into `TaskBudgetLiveState` at every
 * `prepareStep` boundary (see `buildAgentParams`), including requests whose
 * compression feature is disabled and therefore contribute no hook of their own.
 */
export function sumStepUsageTokens(steps: ReadonlyArray<{ usage?: unknown }> | undefined): number {
  let total = 0
  for (const step of steps ?? []) {
    const usage = step.usage as { totalTokens?: unknown; inputTokens?: unknown; outputTokens?: unknown } | undefined
    if (!usage || typeof usage !== 'object') continue
    const nestedTotal = readNestedTokenTotal(usage.totalTokens)
    total += nestedTotal > 0 ? nestedTotal : readStepTotalTokens(step as StepResult<ToolSet>)
    // `readStepTotalTokens` only reads flat numbers; add nested input/output
    // totals when the flat total came out empty.
    if (nestedTotal === 0 && typeof usage.totalTokens === 'object') {
      total += readNestedTokenTotal(usage.inputTokens) + readNestedTokenTotal(usage.outputTokens)
    }
  }
  return Math.max(0, Math.floor(total))
}

/** One usage field in V3 nested (`{ total }`) shape; flat numbers pass through `readStepTotalTokens`. */
function readNestedTokenTotal(value: unknown): number {
  if (value && typeof value === 'object' && 'total' in value) {
    const total = (value as { total?: unknown }).total
    return typeof total === 'number' && Number.isFinite(total) ? Math.max(0, total) : 0
  }
  return 0
}

function readStepTotalTokens(step: StepResult<ToolSet>): number {
  const usage = (
    step as unknown as { usage?: { totalTokens?: unknown; inputTokens?: unknown; outputTokens?: unknown } }
  ).usage
  if (!usage || typeof usage !== 'object') return 0
  if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)) {
    return Math.max(0, usage.totalTokens)
  }
  const input = typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0
  const output = typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0
  return Math.max(0, input + output)
}

/**
 * Per-task token budget breaker for #25333. Stops the loop once cumulative
 * step usage reaches `budgetTokens`. `undefined`/non-positive = unlimited.
 *
 * `priorUsedTokens` carries usage recorded by earlier streams of the same
 * task (e.g. a stream that paused on tool approval): approval resumes with a
 * fresh stream whose `steps` start empty, so without the seed the task would
 * get a full fresh budget after every approval. The seed is only a backstop:
 * the AI SDK replays an approved call and starts the next model request
 * before it ever evaluates `stopWhen`, so an already-exhausted budget must be
 * refused before the resumed stream starts (see
 * `createTaskTokenBudgetReachedError` and its caller in `buildAgentParams`).
 *
 * `auxiliary` adds calls made during THIS stream that never enter `steps`
 * (compaction summaries, tool-call repair) — read live on every evaluation
 * so a mid-loop compaction is charged before the next step is billed.
 */
export function createTokenBudgetStopCondition(
  budgetTokens: number | undefined,
  priorUsedTokens: number = 0,
  auxiliary?: TaskAuxiliaryTokenUsage,
  auxiliaryBaseline?: number
): StopCondition<ToolSet> | undefined {
  if (budgetTokens === undefined || !Number.isFinite(budgetTokens) || budgetTokens <= 0) return undefined
  const budget = Math.floor(budgetTokens)
  const seed = Number.isFinite(priorUsedTokens) && priorUsedTokens > 0 ? Math.floor(priorUsedTokens) : 0
  const condition: StopCondition<ToolSet> = ({ steps }) => {
    let total = seed + readAuxiliaryTokensBeyondBaseline(auxiliary, auxiliaryBaseline)
    if (total >= budget) return true
    for (const step of steps) {
      total += readStepTotalTokens(step)
      if (total >= budget) return true
    }
    return total >= budget
  }
  const tracked = trackStopCondition('token-budget', condition)
  const state = trackedStopConditions.get(tracked)
  if (state) state.tokenBudget = { budgetTokens: budget, priorUsedTokens: seed, auxiliary, auxiliaryBaseline }
  return tracked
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

export function getLastTerminalToolFailure(steps: Array<StepResult<ToolSet>>): TerminalToolFailure | undefined {
  const lastStep = steps.at(-1)
  if (!lastStep) return undefined

  for (const result of lastStep.toolResults) {
    if (result.providerExecuted) continue
    const failure = getTrustedLocalToolTerminalFailure(result.output)
    if (failure) return failure
  }

  return undefined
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

/** The terminal error for an exhausted per-task token budget (`task_token_budget_reached`). */
export function createTaskTokenBudgetReachedError(): ToolLoopTerminalError {
  return new ToolLoopTerminalError(TASK_TOKEN_BUDGET_MESSAGE, 'task_token_budget_reached')
}

/** Whether `error` is the canonical per-task token-budget refusal. */
export function isTaskTokenBudgetReachedError(error: unknown): boolean {
  return error instanceof ToolLoopTerminalError && error.i18nKey === 'task_token_budget_reached'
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

  if (wasStopReasonTriggered(stopWhen, 'token-budget', steps)) {
    return createTaskTokenBudgetReachedError()
  }

  // A final text response can push cumulative reported usage over the cap
  // without any client tool call for `stopWhen` to evaluate — the turn would
  // otherwise complete successfully despite exceeding the budget (AC3). Only
  // applies when the predicate never fired: a fired predicate already
  // returned above, and a steer that won over a fired cap keeps its
  // precedence (the tracked step is set in both cases).
  const pendingBudget = findUnfiredTokenBudget(stopWhen)
  if (pendingBudget) {
    let total =
      pendingBudget.priorUsedTokens +
      readAuxiliaryTokensBeyondBaseline(pendingBudget.auxiliary, pendingBudget.auxiliaryBaseline)
    for (const step of steps) total += readStepTotalTokens(step)
    if (total >= pendingBudget.budgetTokens) {
      return createTaskTokenBudgetReachedError()
    }
  }

  return undefined
}

/** The configured cap when its stop predicate never evaluated to true on these steps. */
function findUnfiredTokenBudget(stopWhen: ToolLoopStopWhen):
  | {
      budgetTokens: number
      priorUsedTokens: number
      auxiliary?: TaskAuxiliaryTokenUsage
      auxiliaryBaseline?: number
    }
  | undefined {
  if (!stopWhen) return undefined
  const conditions = Array.isArray(stopWhen) ? stopWhen : [stopWhen]
  for (const condition of conditions) {
    const state = trackedStopConditions.get(condition)
    if (state?.reason === 'token-budget' && state.step === undefined && state.tokenBudget) {
      return state.tokenBudget
    }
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
