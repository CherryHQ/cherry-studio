import type Database from 'better-sqlite3'

/** One applied migration: `created_at` is the folder's millis prefix, `hash` the file-content hash. */
export interface AppliedMigration {
  folderMillis: number
  hash: string
}

const agentHistory0042 = {
  folderMillis: 1795662594367,
  originalHash: '9d6f8519588650f63310279138a9733d2ad03c4361c323fc50168f6d199bc9c6',
  optimizedHash: 'e08d0b24a0baed5af792929261ba48a96c356b444da5f6c794e69ec2434bb905'
}

/** An older backup may be a strict prefix. Only the optimized 0042 also accepts its original SQL hash. */
export function isMigrationChainPrefix(
  applied: readonly AppliedMigration[],
  bundled: readonly AppliedMigration[]
): boolean {
  if (applied.length > bundled.length) return false
  return applied.every(({ folderMillis, hash }, index) => {
    const expected = bundled[index]
    if (folderMillis !== expected.folderMillis) return false
    return (
      hash === expected.hash ||
      (folderMillis === agentHistory0042.folderMillis &&
        hash === agentHistory0042.originalHash &&
        expected.hash === agentHistory0042.optimizedHash)
    )
  })
}

/**
 * Read the COMPLETE applied-migration sequence from a database's
 * `__drizzle_migrations` table, in application order.
 *
 * This is the only legitimate source for a restore journal's `chain`: filling
 * it from the app's bundled migration list (`readMigrationFiles`) would let a
 * forked or ahead-of-code database vouch for itself — drizzle's migrate() is
 * a silent no-op when the DB is ahead (`created_at < folderMillis` guard in
 * its dialect), so the bundled list can be a strict subset of what the DB
 * actually applied. The gate prefix-compares this sequence against the
 * bundled one; a fork (A B′ C vs A B C) differs item-wise even when tips match.
 */
export function readAppliedChain(
  sqlite: Database.Database,
  { allowMissing = false }: { allowMissing?: boolean } = {}
): AppliedMigration[] {
  const table = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
    .get()
  if (!table) {
    if (allowMissing) return []
    throw new Error('readAppliedChain: no __drizzle_migrations table — an unmigrated database cannot be journaled')
  }
  const rows = sqlite.prepare('SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at').all() as Array<{
    hash: string
    created_at: number | string
  }>
  return rows.map((row) => ({ folderMillis: Number(row.created_at), hash: row.hash }))
}
