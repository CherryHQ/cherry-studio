import type { OutputFor } from '../ipc/types'

export type LocalStorageOverview = OutputFor<'app.local_storage.inspect_overview'>
export type LocalStorageCategoryUsage = LocalStorageOverview['categories'][number]
export type LocalStorageCategoryKey = LocalStorageCategoryUsage['key']
export type LocalStorageCompleteness = LocalStorageOverview['completeness']
export type LocalStorageClonedRepo = LocalStorageOverview['clonedRepos'][number]

export type LocalStorageEnvironmentsSnapshot = OutputFor<'app.local_storage.list_environments'>
export type LocalStorageManagedEnvironment = LocalStorageEnvironmentsSnapshot['environments'][number]
export type LocalStorageEnvironmentStatus = LocalStorageManagedEnvironment['status']
export type LocalStorageOrphanDirectory = LocalStorageEnvironmentsSnapshot['orphanDirectories'][number]

export type LocalStorageCleanSafeResult = OutputFor<'app.local_storage.clean_safe_environments'>
