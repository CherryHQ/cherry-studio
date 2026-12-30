import type { OutputFor } from '../ipc/types'

export type LocalStorageOverview = OutputFor<'app.local_storage.inspect_overview'>
export type LocalStorageCategoryUsage = LocalStorageOverview['categories'][number]
export type LocalStorageCategoryKey = LocalStorageCategoryUsage['key']
export type LocalStorageCompleteness = LocalStorageOverview['completeness']
