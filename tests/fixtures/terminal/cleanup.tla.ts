// One admitted pipe, one original Host generation. The OS and observed evidence can diverge.
let rootExited = false
let scopeEmpty = false
let emptyReceived = false
let certified = false
let helperExited = false
let retriedBeforeFrame = false
let hostLost = false
let finished = false
let cleanup = 'none'
let usageHeld = true
let slotHeld = true

export function rootExit() {
  if (!rootExited && !hostLost && !finished) {
    rootExited = true
    cleanup = 'pending'
  }
}

export function descendantsExit() {
  if (rootExited && !helperExited) scopeEmpty = true
}

export function timeout() {
  if (cleanup === 'pending') cleanup = 'unconfirmed'
}

export function retry() {
  if (cleanup === 'unconfirmed' && !finished && !hostLost) {
    if (!emptyReceived) retriedBeforeFrame = true
    cleanup = 'pending'
  }
}

// The control frame and the OS exit notification can arrive in either order.
export function receiveEmpty() {
  if (scopeEmpty && !hostLost && !finished) emptyReceived = true
}

// Hypothetical protocol: only a supervisor that verified zero descendants can certify exit.
export function certifiedExit() {
  if (scopeEmpty && !helperExited && !hostLost) {
    certified = true
    helperExited = true
  }
}

export function helperExit() {
  if (!hostLost) helperExited = true
}

export function loseHost() {
  if (cleanup !== 'confirmed') {
    hostLost = true
    cleanup = 'unconfirmed'
  }
}

// Drain timeout or EOF settles ManagedProcess. A missing frame cannot arrive after this.
export function finishDrain() {
  if (helperExited && !hostLost && !finished) {
    finished = true
    if (emptyReceived || certified) {
      cleanup = 'confirmed'
      usageHeld = false
      slotHeld = false
    } else {
      cleanup = 'unconfirmed'
    }
  }
}

export function protectDescendants() {
  return scopeEmpty || (usageHeld && slotHeld && cleanup !== 'confirmed')
}

export function requireEvidence() {
  return (usageHeld && slotHeld) || ((emptyReceived || certified) && helperExited && cleanup === 'confirmed')
}

export function honorLateEvidence() {
  return !finished || !emptyReceived || (!usageHeld && !slotHeld && cleanup === 'confirmed')
}

export function honorCertificate() {
  return !finished || !certified || (!usageHeld && !slotHeld && cleanup === 'confirmed')
}
