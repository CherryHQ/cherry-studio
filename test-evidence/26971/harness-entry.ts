import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import os from 'node:os'

import { warns } from '@logger'
import { waitForMigrationResources } from '/Volumes/cherrydev/development/cherry-studio/worktrees/issue-26971/src/main/data/db/databaseUpgrade'

// argv[2]: directory that mirrors <install>/resources/migrations/sqlite-drizzle
const MIGRATIONS = process.argv[2] ?? '/Volumes/cherrydev/development/cherry-studio/worktrees/issue-26971/migrations/sqlite-drizzle'

const out = (o) => console.log(JSON.stringify(o))

out({ step: 'platform', platform: process.platform, arch: process.arch, node: process.version, resourcesPath: process.resourcesPath ?? null })

// 1) ready: journal already present -> resolves immediately, no warning
{
  const dir = mkdtempSync(join(tmpdir(), 'harness-ready-'))
  cpSync(MIGRATIONS, dir, { recursive: true })
  const t = performance.now()
  await waitForMigrationResources(dir)
  out({ step: 'ready', resolved: true, elapsedMs: Math.round(performance.now() - t), warnings: warns.length })
  rmSync(dir, { recursive: true, force: true })
}

// 2) late: installer still copying -> waits until the journal lands
{
  const dir = mkdtempSync(join(tmpdir(), 'harness-late-'))
  const t = performance.now()
  const timer = setTimeout(() => cpSync(MIGRATIONS, dir, { recursive: true }), 800)
  await waitForMigrationResources(dir)
  out({ step: 'late', resolved: true, elapsedMs: Math.round(performance.now() - t), warnings: warns.length, journal: 'meta/_journal.json' })
  clearTimeout(timer)
  rmSync(dir, { recursive: true, force: true })
}

// 3) never arrives -> bounded wait then rethrows the underlying ENOENT
{
  const dir = mkdtempSync(join(tmpdir(), 'harness-missing-'))
  const t = performance.now()
  let caught = null
  try {
    await waitForMigrationResources(dir, { timeoutMs: 2000, intervalMs: 250 })
  } catch (error) {
    caught = error
  }
  out({
    step: 'missing',
    resolved: false,
    elapsedMs: Math.round(performance.now() - t),
    code: caught?.code ?? null,
    messageHasJournalPath: Boolean(caught?.message?.includes('meta') && caught?.message?.includes('_journal.json')),
    errorName: caught?.name ?? null,
    warnings: warns.length,
    warnFields: warns.length ? Object.keys(warns[0][1] ?? {}) : []
  })
  rmSync(dir, { recursive: true, force: true })
}
out({ step: 'done', osRelease: os.release() })
