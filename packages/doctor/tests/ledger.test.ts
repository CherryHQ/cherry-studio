import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { canRollback, createLedger, LedgerTransitionError, loadLedger, saveLedger, transition } from '../src/ledger'

function ledgerAt(workDir: string) {
  return createLedger({
    sessionDir: workDir,
    userDataPath: '/tmp/user-data',
    dbPath: '/tmp/user-data/Data/cherrystudio.sqlite',
    backupMode: 'full'
  })
}

describe('ledger', () => {
  it('serializes and reloads with owner-only permissions', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'doctor-ledger-'))
    try {
      const ledger = ledgerAt(workDir)
      saveLedger(ledger)
      expect(loadLedger(workDir)).toMatchObject({ state: 'preflight', backupMode: 'full' })
      if (process.platform !== 'win32') {
        expect(statSync(join(workDir, 'ledger.json')).mode & 0o777).toBe(0o600)
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  })

  it('rejects transitions that skip the backup', () => {
    const ledger = ledgerAt('/tmp/doctor-ledger')
    expect(() => transition(ledger, 'running')).toThrow(LedgerTransitionError)
  })

  it('allows rollback only after the repair was applied', () => {
    const backup = transition(ledgerAt('/tmp/doctor-ledger'), 'backup')
    const running = transition(backup, 'running')
    expect(canRollback(running)).toBe(false)
    const applied = transition(backup, 'running', { appliedAt: 'now' })
    expect(canRollback(applied)).toBe(true)
    expect(canRollback(transition(applied, 'failed'))).toBe(true)
  })
})
