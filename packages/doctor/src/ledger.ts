import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { BackupMode, DbFingerprint } from './types'

export type LedgerState = 'preflight' | 'backup' | 'running' | 'succeeded' | 'failed' | 'rolled_back'

export interface Ledger {
  version: 1
  state: LedgerState
  sessionDir: string
  userDataPath: string
  dbPath: string
  backupMode: BackupMode
  backupPath?: string
  backupSha256?: string
  fingerprint?: DbFingerprint
  model?: { providerId: string; modelId: string }
  appliedAt?: string
  updatedAt: string
  error?: string
}

const TRANSITIONS: Record<LedgerState, LedgerState[]> = {
  preflight: ['backup', 'failed'],
  backup: ['running', 'failed'],
  running: ['succeeded', 'failed'],
  succeeded: [],
  failed: ['rolled_back'],
  rolled_back: []
}

export class LedgerTransitionError extends Error {}

export function ledgerPath(sessionDir: string): string {
  return join(sessionDir, 'ledger.json')
}

export function createLedger(input: Omit<Ledger, 'version' | 'state' | 'updatedAt'>): Ledger {
  return { version: 1, state: 'preflight', updatedAt: new Date().toISOString(), ...input }
}

export function transition(ledger: Ledger, next: LedgerState, patch: Partial<Ledger> = {}): Ledger {
  if (!TRANSITIONS[ledger.state].includes(next)) {
    throw new LedgerTransitionError(`Invalid ledger transition: ${ledger.state} -> ${next}`)
  }
  return { ...ledger, ...patch, state: next, updatedAt: new Date().toISOString() }
}

export function saveLedger(ledger: Ledger): void {
  const file = ledgerPath(ledger.sessionDir)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.tmp`
  writeFileSync(temp, JSON.stringify(ledger, null, 2), { mode: 0o600 })
  renameSync(temp, file)
  chmodSync(file, 0o600)
}

export function loadLedger(sessionDir: string): Ledger | null {
  const file = ledgerPath(sessionDir)
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Ledger
  } catch {
    return null
  }
}

export function canRollback(ledger: Ledger | null): boolean {
  if (!ledger?.appliedAt) return false
  return ledger.state === 'running' || ledger.state === 'failed'
}
