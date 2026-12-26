export interface MigrationIdentity {
  readonly folderMillis: number
  readonly hash: string
}

export type MigrationChainRelation = 'in-sync' | 'behind' | 'ahead' | 'forked'

// Released SQL revisions in order. Drizzle retains the hash recorded on first application.
const agentHistory0042 = {
  folderMillis: 1795662594367,
  hashes: [
    '9d6f8519588650f63310279138a9733d2ad03c4361c323fc50168f6d199bc9c6',
    'e08d0b24a0baed5af792929261ba48a96c356b444da5f6c794e69ec2434bb905',
    '097f9f78219f81f5b7559a0121dbb3cec79ef63e1fe1931354504b6145991b7a'
  ]
}

function isMigrationEntryCompatible(applied: MigrationIdentity, bundled: MigrationIdentity): boolean {
  if (applied.folderMillis !== bundled.folderMillis) return false
  if (applied.hash === bundled.hash) return true
  if (applied.folderMillis !== agentHistory0042.folderMillis) return false
  const revision = agentHistory0042.hashes.indexOf(applied.hash)
  return revision >= 0 && revision < agentHistory0042.hashes.indexOf(bundled.hash)
}

export function compareMigrationChains(
  applied: readonly MigrationIdentity[],
  bundled: readonly MigrationIdentity[]
): MigrationChainRelation {
  for (let i = 0; i < Math.min(applied.length, bundled.length); i++) {
    if (!isMigrationEntryCompatible(applied[i], bundled[i])) return 'forked'
  }
  if (applied.length === bundled.length) return 'in-sync'
  return applied.length < bundled.length ? 'behind' : 'ahead'
}
