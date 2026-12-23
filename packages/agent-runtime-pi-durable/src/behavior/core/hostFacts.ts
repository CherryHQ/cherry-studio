import type { JsonValue, ThreadId } from '@cherrystudio/agent-runtime'

import type { CallKey, GoalBudget } from './facts'

export type CallRef = { readonly thread: ThreadId; readonly key: CallKey }
export type ApprovalAnswer =
  | { readonly kind: 'granted'; readonly args?: JsonValue }
  | { readonly kind: 'denied'; readonly feedback?: string }
  | { readonly kind: 'unavailable'; readonly reason?: string }
  | { readonly kind: 'recheck' }
export type QuestionOption = { readonly label: string; readonly description: string; readonly preview?: string }
export type QuestionItem = {
  readonly question: string
  readonly header: string
  readonly options: readonly QuestionOption[]
  readonly multiSelect: boolean
}
export type QuestionAnswer =
  | {
      readonly status: 'answered'
      readonly answers: { readonly [question: string]: string }
      readonly annotations?: { readonly [question: string]: { readonly notes?: string } }
    }
  | { readonly status: 'declined'; readonly feedback?: string }
  | { readonly status: 'unavailable' }
export type SubagentModelCandidate = {
  readonly key: string
  readonly provider: string
  readonly model: string
  readonly exact: boolean
}
export type ModelFacts = {
  readonly candidates: readonly SubagentModelCandidate[]
  /** The model key of the conversation the call runs in; the host snapshot supplies it, never empty. */
  readonly parentModelKey: string
  /** The model key a child gets when none is named; the host snapshot supplies it, never empty. */
  readonly defaultChildModelKey: string
  /** Whether the conversation's model can call tools; a goal needs it. */
  readonly supportsTools: boolean
}
export type VerifierVerdict = { readonly verdict: 'met' | 'not_met' | 'impossible'; readonly reason: string }
export type GoalDefaults = {
  readonly maxGoalRounds: number
  readonly maxGoalRoundsCeiling: number
  readonly budget?: GoalBudget
  readonly blockedAfter: number
}
export type Autonomy = 'auto' | 'confirm-each-round'
export type PermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'auto'

/** Full settings for the scripted host. Decisions take only the fields they consume. */
export interface HostSettingsSnapshot {
  readonly goalDefaults: GoalDefaults
  readonly autonomy: Autonomy
  readonly permissionMode: PermissionMode
  readonly maxBackground: number
  readonly offloadThreshold: number
}
/** Per-call inputs gathered from host ports before `Ledger.transact`. */
export interface CallInputs {
  readonly now: number
  readonly settings: Omit<HostSettingsSnapshot, 'offloadThreshold'>
  readonly models?: ModelFacts
  readonly verdict?: VerifierVerdict
  readonly args?: JsonValue
}
