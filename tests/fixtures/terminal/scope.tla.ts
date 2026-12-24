// One job-control child survives root exit. A sibling belongs to another session.
let explicit = false
let forced = false
let childAlive = true
let confirmed = false
let signalled = false
let target = 'none'
let identity = 'unknown'

export function requestStop() {
  if (!confirmed) explicit = true
}

export function forceTimer() {
  forced = true
}

export function observeMember() {
  if (forced && childAlive && identity === 'unknown') identity = 'verified'
}

export function denyLookup() {
  if (identity === 'unknown') identity = 'denied'
}

export function retryLookup() {
  if (identity === 'denied' && explicit) identity = 'unknown'
}

// The PID may now resolve to another task before the supervisor rechecks its session.
export function changeOwner() {
  if (identity === 'verified') identity = 'foreign'
}

export function sendSignal() {
  if (explicit && forced && childAlive && identity === 'verified') {
    target = identity
    signalled = true
  }
}

export function childExit() {
  childAlive = false
}

export function scan() {
  if (!childAlive) confirmed = true
}

export function stopIntent() {
  return !signalled || (explicit && forced)
}

export function sessionIsolation() {
  return !signalled || target === 'verified'
}

export function waitForEmptyScan() {
  return !confirmed || !childAlive
}
