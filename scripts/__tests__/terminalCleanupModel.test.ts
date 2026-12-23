import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { expect, it } from 'vitest'

const cli = join(dirname(createRequire(import.meta.url).resolve('tla/package.json')), 'dist/cli.js')
const model = readFileSync(new URL('../../tests/fixtures/terminal/cleanup.tla.ts', import.meta.url), 'utf8')

function check(source: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'terminal-cleanup-'))
  try {
    writeFileSync(join(cwd, 'cleanup.tla.ts'), source)
    const result = spawnSync(process.execPath, [cli, 'cleanup.tla.ts'], { cwd, encoding: 'utf8', timeout: 25000 })
    if (result.error) throw result.error
    return { code: result.status, log: result.stdout + result.stderr }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

it('exhausts the single-pipe cleanup model including timeouts, late frames and Host loss', () => {
  const { code, log } = check(model)
  expect(code, log).toBe(0)
  expect(log).toContain('68 distinct states found, 0 states left on queue.')
}, 30000)

it.each([
  ['ignoring a certified exit as in #29618', 'emptyReceived', 'honorCertificate', 'certifiedExit'],
  ['treating a helper crash as proof', 'helperExited', 'protectDescendants', 'helperExit'],
  ['dropping a late empty frame', 'certified', 'honorLateEvidence', 'receiveEmpty']
])(
  'finds a counterexample for %s',
  (_, decision, invariant, action) => {
    const { code, log } = check(model.replace('if (emptyReceived || certified)', `if (${decision})`))
    expect(code, log).toBe(12)
    expect(log).toContain(`Invariant ${invariant} is violated`)
    expect(log).toContain(`<${action} `)
    expect(log).toContain('<finishDrain ')
  },
  30000
)

// Refute unconditional recovery even with a certified helper exit: Main can lose the Host first.
it('exposes a stranded lease if the Host disappears before reporting cleanup', () => {
  const { code, log } = check(
    model +
      `
export function noStrandedLease() {
  return !(hostLost && certified && usageHeld)
}
`
  )
  expect(code, log).toBe(12)
  expect(log).toContain('Invariant noStrandedLease is violated')
  expect(log).toContain('<loseHost ')
}, 30000)

// Negate the target state to obtain a witness rather than assuming the recovery branch is reachable.
it('reaches release through a late frame after a timeout and retry without a certificate', () => {
  const { code, log } = check(
    model +
      `
export function noRecoveryAfterRetry() {
  return !(retriedBeforeFrame && emptyReceived && !certified && !slotHeld)
}
`
  )
  expect(code, log).toBe(12)
  expect(log).toContain('Invariant noRecoveryAfterRetry is violated')
  expect(log).toMatch(/<timeout .*<retry .*<receiveEmpty .*<finishDrain /s)
}, 30000)

const scope = readFileSync(new URL('../../tests/fixtures/terminal/scope.tla.ts', import.meta.url), 'utf8')

it('exhausts the macOS explicit-stop model with identity denial and session changes', () => {
  const { code, log } = check(scope)
  expect(code, log).toBe(0)
  expect(log).toContain('42 distinct states found, 0 states left on queue.')
}, 30000)

it.each([
  ['implicit root exit', 'explicit && forced && childAlive', 'forced && childAlive', 'stopIntent'],
  [
    'denied lookup',
    "childAlive && identity === 'verified'",
    "childAlive && identity !== 'unknown'",
    'sessionIsolation'
  ],
  [
    'changed session',
    "childAlive && identity === 'verified'",
    "childAlive && (identity === 'verified' || identity === 'foreign')",
    'sessionIsolation'
  ],
  ['signal treated as exit', 'if (!childAlive)', 'if (!childAlive || signalled)', 'waitForEmptyScan']
])(
  'rejects unsafe cleanup on %s',
  (_, from, to, invariant) => {
    const { code, log } = check(scope.replace(from, to))
    expect(code, log).toBe(12)
    expect(log).toContain(`Invariant ${invariant} is violated`)
    expect(log).toContain('<sendSignal ')
  },
  30000
)
