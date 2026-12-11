/**
 * Task-level token consumption controls for #25333.
 *
 * A single user message can fan out into N model calls + web search + MCP
 * tools with no pre-flight confirm and no per-call breakdown ("black box").
 * This module is the shared, framework-agnostic policy core used by:
 *
 * - main `buildAgentParams` (tool-approval forcing + token-budget stop)
 * - renderer composer (pre-send confirm dialog data)
 * - message details UI (per-call breakdown formatting)
 *
 * All functions are pure and side-effect free so they are unit-testable in
 * both main and renderer without application services.
 */

/** What a single assistant task is about to consume. */
export interface TaskToolSignals {
  hasWebSearch: boolean
  hasWebFetch: boolean
  hasMcpTools: boolean
  mcpToolCount: number
  /** Linked MCP servers exposing resources (`mcp_resource_list`/`mcp_resource_read`) but no function tools. */
  mcpResourceServerCount: number
  hasKnowledgeBase: boolean
  /** Assistant owns file attachments or persisted-output tools (fs_read etc). */
  hasFileTools: boolean
  /** Task may delegate to sub-tasks / sub-agents (agent sessions, tool_invoke chains). */
  hasDelegation: boolean
  /** Upper bound on tool steps for this request (assistant maxToolCalls or SDK default). */
  maxToolCalls: number
}

export interface TaskConfirmOptions {
  /** Global `chat.task.confirm_enabled` preference. */
  confirmEnabled: boolean
  /** Global `chat.task.auto_multi_step_enabled` master switch. False = force confirm. */
  autoMultiStepEnabled: boolean
  /** Per-assistant `settings.enableTaskConfirm`. Undefined = inherit (enabled). */
  assistantConfirmEnabled?: boolean
}

export interface TaskTokenBudgetOptions {
  /** Per-assistant budget in total tokens. Undefined/0 = unlimited. */
  assistantBudget?: number
  /** Global `chat.task.token_budget` preference. 0 = unlimited. */
  globalBudget?: number
}

/** Heuristic cost model for the pre-flight estimate. */
export const ESTIMATED_TOKENS_PER_TOOL_CALL = 2000
export const ESTIMATED_TOKENS_PER_SEARCH = 1500
export const DEFAULT_TASK_TOKEN_BUDGET = 200_000
export const MIN_TASK_TOKEN_BUDGET = 1000
export const MAX_TASK_TOKEN_BUDGET = 10_000_000

export type TaskRiskLevel = 'none' | 'low' | 'high'

export interface TaskRisk {
  level: TaskRiskLevel
  reasons: string[]
}

/** Minimal step usage shape (AI SDK StepResult usage + tool names). */
export interface TaskStepUsage {
  inputTokens?: number | null
  outputTokens?: number | null
  totalTokens?: number | null
  toolNames?: readonly string[]
}

export interface TaskCallBreakdownEntry {
  index: number
  toolNames: readonly string[]
  inputTokens: number
  outputTokens: number
  totalTokens: number
}

export function describeTaskConsumptionRisk(signals: TaskToolSignals): TaskRisk {
  const reasons: string[] = []
  if (signals.hasWebSearch) reasons.push('web_search')
  if (signals.hasWebFetch) reasons.push('web_fetch')
  if (signals.hasMcpTools) {
    if (signals.mcpToolCount > 1) {
      reasons.push(`mcp_tools:${signals.mcpToolCount}`)
    } else if (signals.mcpToolCount === 1) {
      reasons.push('mcp_tools')
    }
    // Resource-only servers expose no function tools, but remote reads are
    // still remote calls worth naming in the pre-flight dialog.
    if (signals.mcpResourceServerCount > 0) {
      reasons.push('mcp_resources')
    }
  }
  if (signals.hasKnowledgeBase) reasons.push('knowledge_base')
  if (signals.hasDelegation) reasons.push('subtask')
  if (signals.maxToolCalls > 1) reasons.push(`multi_step:${signals.maxToolCalls}`)

  if (reasons.length === 0) return { level: 'none', reasons }
  const high = signals.hasWebSearch || signals.hasWebFetch || signals.hasMcpTools || signals.hasDelegation
  return { level: high ? 'high' : 'low', reasons }
}

/**
 * Whether this task must ask the user before running tools.
 *
 * - No tool signals, no confirm — a plain single-step message never prompts.
 * - Master switch off (`autoMultiStepEnabled === false`) forces confirm for
 *   any tool task, even when the global or per-assistant opt-outs are set:
 *   the switch is the explicit "always confirm" promise and wins over both.
 * - Otherwise confirm when enabled globally + per-assistant and the task
 *   carries a high-risk signal (web / MCP / delegation).
 *
 * Scope: Assistant chat turns only. Caller-owned requests (Pi Agent, API
 * gateway) resolve their tools under the caller's own permission rules and
 * never reach this policy (see `resolveTaskConfirmRequired`).
 */
export function shouldRequireTaskConfirm(signals: TaskToolSignals, opts: TaskConfirmOptions): boolean {
  const risk = describeTaskConsumptionRisk(signals)
  if (risk.level === 'none') return false
  if (!opts.autoMultiStepEnabled) return true
  const assistantEnabled = opts.assistantConfirmEnabled ?? true
  if (!opts.confirmEnabled || !assistantEnabled) return false
  return risk.level === 'high'
}

/** Rough pre-flight token estimate for the confirm dialog. */
export function resolveTaskTokenEstimate(signals: TaskToolSignals): {
  estimatedCalls: number
  estimatedTokens: number
} {
  const estimatedCalls = Math.max(1, signals.maxToolCalls)
  let estimatedTokens = estimatedCalls * ESTIMATED_TOKENS_PER_TOOL_CALL
  if (signals.hasWebSearch) estimatedTokens += ESTIMATED_TOKENS_PER_SEARCH
  if (signals.hasWebFetch) estimatedTokens += ESTIMATED_TOKENS_PER_SEARCH
  return { estimatedCalls, estimatedTokens }
}

/** Effective per-task token budget. 0 / undefined = unlimited. */
export function resolveTaskTokenBudget(opts: TaskTokenBudgetOptions): number | undefined {
  const assistant = normalizeBudget(opts.assistantBudget)
  if (assistant !== undefined) return assistant
  const global = normalizeBudget(opts.globalBudget)
  if (global !== undefined) return global
  return undefined
}

function normalizeBudget(value: number | undefined): number | undefined {
  if (value === undefined || value === null) return undefined
  if (!Number.isFinite(value) || value <= 0) return undefined
  const clamped = Math.floor(value)
  if (clamped < MIN_TASK_TOKEN_BUDGET) return MIN_TASK_TOKEN_BUDGET
  if (clamped > MAX_TASK_TOKEN_BUDGET) return MAX_TASK_TOKEN_BUDGET
  return clamped
}

/** Sum step usages (missing totals are derived from input+output). */
export function sumStepTokens(steps: readonly TaskStepUsage[]): {
  inputTokens: number
  outputTokens: number
  totalTokens: number
} {
  let inputTokens = 0
  let outputTokens = 0
  let totalTokens = 0
  for (const step of steps) {
    const input = Math.max(0, step.inputTokens ?? 0)
    const output = Math.max(0, step.outputTokens ?? 0)
    const total =
      step.totalTokens !== undefined && step.totalTokens !== null ? Math.max(0, step.totalTokens) : input + output
    inputTokens += input
    outputTokens += output
    totalTokens += total
  }
  return { inputTokens, outputTokens, totalTokens }
}

export function shouldTripTokenBudget(usedTotalTokens: number, budgetTokens: number | undefined): boolean {
  if (budgetTokens === undefined) return false
  if (!Number.isFinite(usedTotalTokens) || !Number.isFinite(budgetTokens)) return false
  if (budgetTokens <= 0) return false
  return usedTotalTokens >= budgetTokens
}

/**
 * Per-call breakdown for the transparency UI. Input rows are AI SDK step
 * usages; output rows always carry concrete numbers (unknown = 0) so the
 * table never renders NaN.
 */
export function formatTaskCallBreakdown(steps: readonly TaskStepUsage[]): TaskCallBreakdownEntry[] {
  return steps.map((step, index) => {
    const inputTokens = Math.max(0, step.inputTokens ?? 0)
    const outputTokens = Math.max(0, step.outputTokens ?? 0)
    const totalTokens =
      step.totalTokens !== undefined && step.totalTokens !== null
        ? Math.max(0, step.totalTokens)
        : inputTokens + outputTokens
    return {
      index: index + 1,
      toolNames: step.toolNames ?? [],
      inputTokens,
      outputTokens,
      totalTokens
    }
  })
}

/** Build signals from already-resolved tool metadata (no service access). */
export function buildTaskToolSignals(input: {
  webSearchRoute?: string
  webFetchRoute?: string
  mcpToolCount?: number
  /** Linked MCP servers exposing resources but no function tools. */
  mcpResourceServerCount?: number
  hasKnowledgeBase?: boolean
  hasFileTools?: boolean
  hasDelegation?: boolean
  maxToolCalls?: number
}): TaskToolSignals {
  const mcpToolCount = Math.max(0, input.mcpToolCount ?? 0)
  const mcpResourceServerCount = Math.max(0, Math.floor(input.mcpResourceServerCount ?? 0))
  return {
    hasWebSearch: input.webSearchRoute !== undefined && input.webSearchRoute !== 'none',
    hasWebFetch: input.webFetchRoute !== undefined && input.webFetchRoute !== 'none',
    hasMcpTools: mcpToolCount > 0 || mcpResourceServerCount > 0,
    mcpToolCount,
    mcpResourceServerCount,
    hasKnowledgeBase: input.hasKnowledgeBase ?? false,
    hasFileTools: input.hasFileTools ?? false,
    hasDelegation: input.hasDelegation ?? false,
    maxToolCalls: Math.max(1, Math.floor(input.maxToolCalls ?? 1))
  }
}
