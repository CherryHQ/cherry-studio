import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { CURRENT_SQLITE_SCHEMA_VERSION } from '@earendil-works/pi-durable/storage/sqlite'
import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { allocateDurableBackendTx } from '@main/ai/runtime/piDurable/durableContext'

import {
  createDurableBackend as initializeDurableBackend,
  DurableStoreMigrationRequiredError,
  openDurableStorage
} from '../durableNativeContext'
import { EXPECTED_DURABLE_SQLITE_SCHEMA_VERSION, MIN_MIGRATABLE_DURABLE_SCHEMA_VERSION } from '../durableStoreMigration'

function downgradeStoreToV2(filePath: string) {
  const db = new DatabaseSync(filePath)
  try {
    db.exec(`
      UPDATE durable_schema SET version = 2 WHERE singleton = 1;
      UPDATE tasks SET kind = json_quote(kind);
      UPDATE submissions SET request_id = json_quote(request_id) WHERE request_id IS NOT NULL;
      UPDATE documents SET kind = json_quote(kind), key_value = json_quote(key_value);
    `)
  } finally {
    db.close()
  }
}

function readSchemaVersion(filePath: string): unknown {
  const db = new DatabaseSync(filePath, { readOnly: true })
  try {
    return (
      db.prepare('SELECT version FROM durable_schema WHERE singleton = 1').get() as { version: unknown } | undefined
    )?.version
  } finally {
    db.close()
  }
}

async function createDurableBackend() {
  const backend = application.get('DbService').withWriteTx(allocateDurableBackendTx)
  return initializeDurableBackend(backend.id)
}

describe('Pi Durable SQLite schema migration contract', () => {
  setupTestDatabase()
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cherry-durable-migration-'))
    vi.mocked(application.getPath).mockImplementation((key, file) => (file ? join(root, key, file) : join(root, key)))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })

  // Upgrade gate: forces an explicit audit of migration ownership checks, compact.js, and legacy fixtures on schema bumps.
  it('locks EXPECTED_DURABLE_SQLITE_SCHEMA_VERSION to upstream CURRENT_SQLITE_SCHEMA_VERSION', () => {
    expect(CURRENT_SQLITE_SCHEMA_VERSION).toBe(EXPECTED_DURABLE_SQLITE_SCHEMA_VERSION)
    expect(MIN_MIGRATABLE_DURABLE_SCHEMA_VERSION).toBeLessThanOrEqual(EXPECTED_DURABLE_SQLITE_SCHEMA_VERSION)
  })

  // Catches strict zero-write callers mutating an unmigrated legacy store on disk.
  it('refuses migration without modifying disk when migration policy is forbid', async () => {
    const backend = await createDurableBackend()
    const filePath = application.getPath('feature.agents.durable.stores', backend.fileName)
    downgradeStoreToV2(filePath)
    const before = readFileSync(filePath)

    await expect(openDurableStorage(contexts.durableStore(backend.id), 'ro', { migration: 'forbid' })).rejects.toThrow(
      DurableStoreMigrationRequiredError
    )
    expect(readFileSync(filePath)).toEqual(before)
    expect(readSchemaVersion(filePath)).toBe(2)
  })

  // Catches future schema versions (e.g. from a newer Cherry build) being altered or misclassified as migratable.
  it('fails closed without modifying disk on unsupported future schema versions', async () => {
    const backend = await createDurableBackend()
    const filePath = application.getPath('feature.agents.durable.stores', backend.fileName)
    const futureVersion = CURRENT_SQLITE_SCHEMA_VERSION + 1
    const db = new DatabaseSync(filePath)
    try {
      db.prepare('UPDATE durable_schema SET version = ? WHERE singleton = 1').run(futureVersion)
    } finally {
      db.close()
    }
    const before = readFileSync(filePath)

    await expect(openDurableStorage(contexts.durableStore(backend.id), 'rw')).rejects.toThrow(
      'Durable SQLite schema requires explicit migration'
    )
    expect(readFileSync(filePath)).toEqual(before)
    expect(readSchemaVersion(filePath)).toBe(futureVersion)
  })

  // Catches concurrent opens of the same legacy v2 store racing on SQLite migration locks.
  it('serializes concurrent ro/rw opens of the same legacy v2 store without SQLITE_BUSY', async () => {
    const backend = await createDurableBackend()
    const filePath = application.getPath('feature.agents.durable.stores', backend.fileName)
    downgradeStoreToV2(filePath)

    const row = contexts.durableStore(backend.id)
    const opened = await Promise.all([
      openDurableStorage(row, 'ro'),
      openDurableStorage(row, 'ro'),
      openDurableStorage(row, 'rw'),
      openDurableStorage(row, 'ro'),
      openDurableStorage(row, 'rw')
    ])
    try {
      expect(opened).toHaveLength(5)
      expect(readSchemaVersion(filePath)).toBe(CURRENT_SQLITE_SCHEMA_VERSION)
    } finally {
      await Promise.all(opened.map((storage) => storage.close(BACKGROUND_CONTEXT)))
    }
  })

  // Catches a mismatched concurrent caller poisoning a subsequent rightful owner open on the same file.
  it('rejects a mismatched caller without mutating disk or blocking a subsequent valid open', async () => {
    const left = await createDurableBackend()
    const right = await createDurableBackend()
    const rightPath = application.getPath('feature.agents.durable.stores', right.fileName)
    const leftPath = application.getPath('feature.agents.durable.stores', left.fileName)
    downgradeStoreToV2(rightPath)
    copyFileSync(rightPath, leftPath)
    const before = readFileSync(leftPath)

    await expect(openDurableStorage(contexts.durableStore(left.id), 'rw')).rejects.toThrow('identity')
    expect(readFileSync(leftPath)).toEqual(before)
    expect(readSchemaVersion(leftPath)).toBe(2)

    const valid = await openDurableStorage(contexts.durableStore(right.id), 'ro')
    try {
      expect(readSchemaVersion(rightPath)).toBe(CURRENT_SQLITE_SCHEMA_VERSION)
    } finally {
      await valid.close(BACKGROUND_CONTEXT)
    }
  })
})
