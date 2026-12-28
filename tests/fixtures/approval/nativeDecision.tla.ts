import { authorizeNativeTool } from '../../../src/main/ai/toolApproval/nativeDecision.ts'

// Independent finite-domain model for native tool authorization across Pi Durable and Claude Code profiles.
// readonlyEventTurn is enforced at the Pi adapter boundary (piToolGate.ts, tested in piApprovalFacts.test.ts), outside pure nativeDecision.ts.
let category = 0
let mode = 0
let interactionKind = 0
let planning = false
let profile = 0
let hold = 0
let qual = 0

export function nextCategory() {
  category = (category + 1) % 5
}
export function nextMode() {
  mode = (mode + 1) % 5
}
export function nextInteraction() {
  interactionKind = (interactionKind + 1) % 6
}
export function togglePlanning() {
  planning = !planning
}
export function toggleProfile() {
  profile = (profile + 1) % 2
}
export function nextHold() {
  hold = (hold + 1) % 5
}
export function nextQual() {
  qual = (qual + 1) % 4
}

function current() {
  const cat = (['read', 'edit', 'shell', 'meta', 'other'] as const)[category]
  const permission = (['default', 'acceptEdits', 'auto', 'bypassPermissions', 'plan'] as const)[mode]
  const isClaude = profile === 1
  const currentTurn =
    interactionKind === 5 ? ('none' as const) : interactionKind >= 3 ? ('headless' as const) : ('interactive' as const)
  const userResponse =
    interactionKind === 0 ? ('stream' as const) : interactionKind <= 2 ? ('message' as const) : ('unavailable' as const)
  const autoApproveHeadlessTools = interactionKind === 4 || interactionKind === 5
  const headlessTurn = isClaude && interactionKind === 3
  const subagent = isClaude && (interactionKind === 2 || interactionKind === 5)

  const insideRoots = cat === 'read' ? qual >= 2 : cat === 'edit' ? qual >= 1 : undefined
  const escalatedFromAcceptEdits = cat === 'edit' && qual === 2
  const sandboxContained = cat === 'shell' ? qual % 2 === 1 : false
  const readOnlyShell = cat === 'shell' ? qual >= 2 : false
  const interactiveOnly = hold === 4 || (cat === 'meta' && (qual === 1 || qual === 2)) || (cat === 'other' && qual >= 2)
  const baselineAuto =
    (cat === 'read' && qual % 2 === 1) ||
    (cat === 'edit' && qual >= 2) ||
    (cat === 'meta' && qual >= 2) ||
    (cat === 'other' && qual % 2 === 1)
  const hardBlock = hold === 1 ? 'blocked' : undefined
  const globalInstall = hold === 2
  const explicitAsk = hold === 3
  const alwaysAsk = hold === 4

  const facts = {
    category: cat,
    hardBlock,
    insideRoots,
    sandboxContained,
    readOnlyShell,
    hasShellCommand: true,
    globalInstall,
    explicitAsk,
    interactiveOnly,
    alwaysAsk,
    escalatedFromAcceptEdits,
    baselineAuto
  }
  const interaction = { currentTurn, userResponse, autoApproveHeadlessTools }
  const options = {
    planning,
    runtimeClassifiesAuto: isClaude,
    headlessTurn,
    subagent,
    requireStreamForOrdinaryAsk: isClaude
  }
  const result = authorizeNativeTool(facts, permission, interaction, options).kind
  return {
    cat,
    permission,
    planning,
    isClaude,
    currentTurn,
    userResponse,
    autoApproveHeadlessTools,
    headlessTurn,
    subagent,
    insideRoots,
    escalatedFromAcceptEdits,
    sandboxContained,
    readOnlyShell,
    interactiveOnly,
    baselineAuto,
    hardBlock,
    globalInstall,
    explicitAsk,
    alwaysAsk,
    result
  }
}

export function hardBlockAlwaysBlocks() {
  const s = current()
  return s.hardBlock === undefined || s.result === 'block'
}

export function interactiveRequiresResponder() {
  const s = current()
  return !(s.interactiveOnly && s.userResponse === 'unavailable') || s.result === 'block'
}

export function alwaysAskNeverAutoAllows() {
  const s = current()
  return !s.alwaysAsk || s.result !== 'allow'
}

export function planIsReadOnly() {
  const s = current()
  if (!(s.planning || s.permission === 'plan')) return true
  if (s.globalInstall) return s.result === 'block'
  if (s.cat === 'shell' && !s.readOnlyShell) return s.result === 'block'
  if (s.cat === 'edit' && !s.interactiveOnly) return s.result === 'block'
  return true
}

export function holdsNeverAutoAllowBelowBypass() {
  const s = current()
  if (s.permission === 'bypassPermissions') return true
  if (s.globalInstall || s.explicitAsk || s.alwaysAsk) return s.result !== 'allow'
  return true
}

export function exactNativeContract() {
  const s = current()
  if (s.hardBlock !== undefined) return s.result === 'block'
  const canAnswer = s.userResponse !== 'unavailable'
  if ((s.interactiveOnly || s.alwaysAsk) && !canAnswer) return s.result === 'block'

  const inPlan = s.planning || s.permission === 'plan'
  if (inPlan) {
    if (s.globalInstall) return s.result === 'block'
    if (s.cat === 'shell' && !s.readOnlyShell) return s.result === 'block'
    if (s.explicitAsk && s.cat !== 'meta' && !s.interactiveOnly) return s.result === 'block'
    const readable =
      (s.cat === 'read' && s.insideRoots === true) ||
      (s.cat === 'shell' && s.readOnlyShell) ||
      s.cat === 'meta' ||
      s.interactiveOnly
    if (!readable) return s.result === 'block'
  }

  if (s.permission === 'bypassPermissions' && !s.alwaysAsk) return s.result === 'allow'

  const hasHold = s.globalInstall || s.explicitAsk || s.alwaysAsk
  if (hasHold && !canAnswer) return s.result === 'block'

  const readOk = s.cat === 'read' && s.insideRoots === true
  const autoReadOutside = !s.isClaude && s.cat === 'read' && s.permission === 'auto'
  const headlessEdit = s.currentTurn === 'headless' && !canAnswer && s.autoApproveHeadlessTools
  const editOk =
    s.cat === 'edit' &&
    s.insideRoots === true &&
    !s.escalatedFromAcceptEdits &&
    (s.permission === 'acceptEdits' || (!s.isClaude && s.permission === 'auto') || headlessEdit)
  const shellAuto = s.cat === 'shell' && s.permission === 'auto'
  const otherAuto = !s.isClaude && s.cat === 'other' && s.permission === 'auto'
  const baseAuto = s.baselineAuto && !(s.escalatedFromAcceptEdits && s.permission === 'acceptEdits')

  if (
    !hasHold &&
    (s.sandboxContained ||
      s.cat === 'meta' ||
      readOk ||
      autoReadOutside ||
      editOk ||
      shellAuto ||
      otherAuto ||
      baseAuto)
  ) {
    return s.result === 'allow'
  }

  const shellConsent = s.cat === 'shell' && s.permission !== 'auto' && s.permission !== 'bypassPermissions'
  const needsResponse = hasHold || s.interactiveOnly || shellConsent
  if (s.headlessTurn && !needsResponse) return s.result === 'allow'
  if (!canAnswer) return s.result === 'block'
  if (s.isClaude && s.userResponse !== 'stream' && !needsResponse && !s.subagent) return s.result === 'block'
  return s.result === 'ask'
}
