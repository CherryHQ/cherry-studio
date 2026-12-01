import {
  buildTaskToolSignals,
  describeTaskConsumptionRisk,
  resolveTaskTokenEstimate,
  shouldRequireTaskConfirm,
  type TaskToolSignals
} from '@shared/ai/taskTokenControl'
import type { Assistant } from '@shared/data/types/assistant'

export interface TaskConfirmSnapshot {
  required: boolean
  reasons: string[]
  estimatedCalls: number
  estimatedTokens: number
  toolCount: number
}

interface TaskConfirmInputs {
  assistant?: Pick<Assistant, 'settings'> | null
  mcpToolCount?: number
  webSearchEnabled?: boolean
  knowledgeBaseCount?: number
  hasDelegation?: boolean
  maxToolCalls?: number
  confirmEnabledPreference?: boolean
  autoMultiStepEnabledPreference?: boolean
  showCallDetailsPreference?: boolean
}

export function getTaskConfirmSnapshot(inputs: TaskConfirmInputs): TaskConfirmSnapshot {
  const signals: TaskToolSignals = buildTaskToolSignals({
    webSearchRoute: inputs.webSearchEnabled ? 'client' : 'none',
    webFetchRoute: inputs.webSearchEnabled ? 'client' : 'none',
    mcpToolCount: inputs.mcpToolCount ?? 0,
    hasKnowledgeBase: (inputs.knowledgeBaseCount ?? 0) > 0,
    hasDelegation: inputs.hasDelegation ?? false,
    maxToolCalls: inputs.maxToolCalls ?? 1
  })
  const required = shouldRequireTaskConfirm(signals, {
    confirmEnabled: inputs.confirmEnabledPreference ?? true,
    autoMultiStepEnabled: inputs.autoMultiStepEnabledPreference ?? true,
    assistantConfirmEnabled: inputs.assistant?.settings?.enableTaskConfirm
  })
  const { reasons } = describeTaskConsumptionRisk(signals)
  const { estimatedCalls, estimatedTokens } = resolveTaskTokenEstimate(signals)
  return {
    required,
    reasons,
    estimatedCalls,
    estimatedTokens,
    toolCount: signals.mcpToolCount + (signals.hasWebSearch ? 1 : 0) + (signals.hasWebFetch ? 1 : 0)
  }
}

/** Whether the per-call breakdown section should render. Defaults to visible. */
export function shouldShowCallDetails(preference: boolean | undefined): boolean {
  return preference ?? true
}
