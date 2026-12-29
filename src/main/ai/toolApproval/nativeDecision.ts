// Pure decision function: keep zero runtime imports so tla-ts can execute this module standalone.
import type { JsonValue } from '@cherrystudio/agent-runtime'
import type { AgentPermissionMode as PermissionMode } from '@shared/data/api/schemas/agents'

import type { ApprovalDecision } from './toolDecision'
import type { ToolGuardInteractionState } from './toolGuards'

export const NATIVE_PLAN_BLOCK =
  'Plan mode is read-only: this call would change something. Finish the plan, then call exit_plan_mode to ask the user to approve it.'
export const NATIVE_UNATTENDED_BLOCK =
  'This unattended turn cannot request tool approval. Use bypassPermissions or retry interactively.'
export const NATIVE_EXPLICIT_ASK_UNATTENDED_BLOCK =
  'This tool always requires user approval and cannot run unattended. Retry interactively.'
export const NATIVE_INTERACTIVE_UNATTENDED_BLOCK =
  'This channel or scheduled turn has no interactive responder, so proceed without asking the user and state your assumptions instead.'
export const NATIVE_OUT_OF_TURN_BLOCK =
  'This tool call arrived after its turn had already ended, so no one can approve it. Request it again in your next turn if you still need it.'

export type NativeToolCategory = 'read' | 'edit' | 'shell' | 'meta' | 'other'

export interface NativeToolFacts {
  readonly category: NativeToolCategory
  readonly hardBlock?: string
  readonly insideRoots?: boolean
  readonly sandboxContained?: boolean
  readonly readOnlyShell?: boolean
  readonly hasShellCommand?: boolean
  readonly globalInstall?: boolean
  readonly explicitAsk?: boolean
  readonly interactiveOnly?: boolean
  readonly alwaysAsk?: boolean
  readonly escalatedFromAcceptEdits?: boolean
  readonly baselineAuto?: boolean
}

export interface NativePolicyReasons {
  readonly plan?: string
  readonly shellPlan?: string
  readonly globalInstallPlan?: string
  readonly globalInstallUnattended?: string
  readonly interactiveUnattended?: string
  readonly explicitAskUnattended?: string
  readonly unattended?: string
  readonly outOfTurn?: string
}

export interface NativePolicyOptions {
  readonly planning?: boolean
  readonly runtimeClassifiesAuto?: boolean
  /** Only headless turns auto-allow ordinary calls that need no user response. */
  readonly headlessTurn?: boolean
  /** A subagent's ordinary ask stays presentable as its own message after the parent stream ends. */
  readonly subagent?: boolean
  readonly requireStreamForOrdinaryAsk?: boolean
  readonly details?: JsonValue
  readonly reasons?: NativePolicyReasons
}

export function authorizeNativeTool(
  facts: NativeToolFacts,
  mode: PermissionMode | undefined,
  interaction: ToolGuardInteractionState,
  options: NativePolicyOptions = {}
): ApprovalDecision {
  const reasons = options.reasons
  if (facts.hardBlock !== undefined) return { kind: 'block', reason: facts.hardBlock }

  const inPlan = options.planning === true || mode === 'plan'
  const canAnswer = interaction.userResponse !== 'unavailable'

  if ((facts.interactiveOnly || facts.alwaysAsk) && !canAnswer) {
    return { kind: 'block', reason: reasons?.interactiveUnattended ?? NATIVE_INTERACTIVE_UNATTENDED_BLOCK }
  }

  if (inPlan) {
    if (facts.globalInstall) {
      return { kind: 'block', reason: reasons?.globalInstallPlan ?? reasons?.plan ?? NATIVE_PLAN_BLOCK }
    }
    if (facts.category === 'shell' && !facts.readOnlyShell) {
      return { kind: 'block', reason: reasons?.shellPlan ?? reasons?.plan ?? NATIVE_PLAN_BLOCK }
    }
    const isPlanReadable =
      (facts.category === 'read' && facts.insideRoots === true) ||
      (facts.category === 'shell' && facts.readOnlyShell === true) ||
      facts.category === 'meta' ||
      facts.interactiveOnly === true
    // Role-level asks (such as Support shell calls) stay blocked in plan mode even for read-only commands.
    if (facts.explicitAsk && facts.category !== 'meta' && !facts.interactiveOnly) {
      return { kind: 'block', reason: reasons?.plan ?? NATIVE_PLAN_BLOCK }
    }
    if (!isPlanReadable) {
      return { kind: 'block', reason: reasons?.plan ?? NATIVE_PLAN_BLOCK }
    }
  }

  if (mode === 'bypassPermissions' && !facts.alwaysAsk) return { kind: 'allow' }

  const hasHold = facts.globalInstall === true || facts.explicitAsk === true || facts.alwaysAsk === true
  if (hasHold && !canAnswer) {
    if (facts.globalInstall) {
      return {
        kind: 'block',
        reason: reasons?.globalInstallUnattended ?? reasons?.unattended ?? NATIVE_UNATTENDED_BLOCK
      }
    }
    return {
      kind: 'block',
      reason: reasons?.explicitAskUnattended ?? reasons?.unattended ?? NATIVE_EXPLICIT_ASK_UNATTENDED_BLOCK
    }
  }

  const isReadInside = facts.category === 'read' && facts.insideRoots === true
  const autoReadOutside = !options.runtimeClassifiesAuto && facts.category === 'read' && mode === 'auto'
  const isEditInside = facts.category === 'edit' && facts.insideRoots === true
  const headlessEdit =
    interaction.currentTurn === 'headless' &&
    interaction.userResponse === 'unavailable' &&
    interaction.autoApproveHeadlessTools === true
  const permittedEdit =
    isEditInside &&
    !facts.escalatedFromAcceptEdits &&
    (mode === 'acceptEdits' || (!options.runtimeClassifiesAuto && mode === 'auto') || headlessEdit)
  const autoShell = facts.category === 'shell' && facts.hasShellCommand !== false && mode === 'auto'
  const autoOther = !options.runtimeClassifiesAuto && facts.category === 'other' && mode === 'auto'
  const baselineAuto =
    facts.baselineAuto === true && !(facts.escalatedFromAcceptEdits === true && mode === 'acceptEdits')

  if (
    !hasHold &&
    (facts.sandboxContained === true ||
      facts.category === 'meta' ||
      isReadInside ||
      autoReadOutside ||
      permittedEdit ||
      autoShell ||
      autoOther ||
      baselineAuto)
  ) {
    return { kind: 'allow' }
  }

  const shellRequiresModeConsent =
    facts.category === 'shell' && (facts.hasShellCommand === false || (mode !== 'auto' && mode !== 'bypassPermissions'))
  const requiresUserResponse = hasHold || facts.interactiveOnly === true || shellRequiresModeConsent

  if (options.headlessTurn === true && !requiresUserResponse) return { kind: 'allow' }

  if (!canAnswer) {
    return {
      kind: 'block',
      reason:
        options.requireStreamForOrdinaryAsk === true
          ? (reasons?.outOfTurn ?? NATIVE_OUT_OF_TURN_BLOCK)
          : (reasons?.unattended ?? NATIVE_UNATTENDED_BLOCK)
    }
  }
  if (
    options.requireStreamForOrdinaryAsk === true &&
    interaction.userResponse !== 'stream' &&
    !requiresUserResponse &&
    options.subagent !== true
  ) {
    return { kind: 'block', reason: reasons?.outOfTurn ?? NATIVE_OUT_OF_TURN_BLOCK }
  }

  return options.details === undefined ? { kind: 'ask' } : { kind: 'ask', details: options.details }
}
