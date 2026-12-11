export const DATABASE_UPGRADE_COMPLETED_CHANNEL = 'database-upgrade:completed'

export interface DatabaseUpgradeBridge {
  whenComplete(): Promise<void>
}
