import { authorizeTool, toolExposure } from '../../../src/main/ai/toolApproval/toolDecision.ts'

// These inputs vary independently. No expected outcome may come from a production helper.
let enabled = true
let automatic = false
let readOnly = false
let interactiveOnly = false
let alwaysAsk = false
let explicitAsk = false
let planning = false
let mode = 0
let turn = 0
let response = 0

export function toggleEnabled() {
  enabled = !enabled
}
export function toggleAutomatic() {
  automatic = !automatic
}
export function toggleReadOnly() {
  readOnly = !readOnly
}
export function toggleInteractiveOnly() {
  interactiveOnly = !interactiveOnly
}
export function toggleAlwaysAsk() {
  alwaysAsk = !alwaysAsk
}
export function toggleAsk() {
  explicitAsk = !explicitAsk
}
export function togglePlanning() {
  planning = !planning
}
export function nextMode() {
  mode = (mode + 1) % 5
}
export function nextTurn() {
  turn = (turn + 1) % 3
}
export function nextResponder() {
  response = (response + 1) % 3
}

function access() {
  return { enabled, approval: automatic ? 'auto' : 'prompt', readOnly, interactiveOnly, alwaysAsk } as const
}

export function consent() {
  const permission = (['default', 'acceptEdits', 'auto', 'bypassPermissions', 'plan'] as const)[mode]
  // A separate background responder can outlive the foreground turn.
  const currentTurn = (['interactive', 'headless', 'none'] as const)[turn]
  const userResponse = (['stream', 'message', 'unavailable'] as const)[response]
  const result = authorizeTool(access(), permission, { currentTurn, userResponse }, { planning, explicitAsk }).kind
  const canAnswer = userResponse !== 'unavailable'
  const validTurn = currentTurn !== 'none' || canAnswer
  const interactive = currentTurn !== 'headless' && canAnswer
  const writable = !planning && permission !== 'plan'
  const eligible = enabled && validTurn && (interactive || !interactiveOnly) && (writable || readOnly)
  if (!eligible) return result === 'block'

  // Full Access with a manual tool records current compatibility behavior.
  const consentRequired = alwaysAsk || explicitAsk || (!automatic && permission !== 'bypassPermissions')
  return consentRequired ? result === (canAnswer ? 'ask' : 'block') : result === 'allow'
}

export function discovery() {
  const exposed = toolExposure(access())
  return enabled ? exposed?.needsApproval === (alwaysAsk || !automatic) : exposed === undefined
}
