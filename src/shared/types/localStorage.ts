import type { OutputFor } from '../ipc/types'

/** Retention choices in days. Zero disables automatic release. */
export const WORKTREE_AUTO_RELEASE_DAYS = [0, 7, 14, 30, 90] as const

export type LocalStorageOverview = OutputFor<'app.local_storage.inspect_overview'>
export type LocalStorageCategoryUsage = LocalStorageOverview['categories'][number]
export type LocalStorageCategoryKey = LocalStorageCategoryUsage['key']
export type LocalStorageCompleteness = LocalStorageOverview['completeness']
export type LocalStorageReposSnapshot = OutputFor<'app.local_storage.list_repos'>
export type LocalStorageClonedRepo = LocalStorageReposSnapshot['repos'][number]

export type LocalStorageEnvironmentsSnapshot = OutputFor<'app.local_storage.list_environments'>
export type LocalStorageManagedEnvironment = LocalStorageEnvironmentsSnapshot['environments'][number]
export type LocalStorageEnvironmentStatus = LocalStorageManagedEnvironment['status']
export type LocalStorageOrphanDirectory = LocalStorageEnvironmentsSnapshot['orphanDirectories'][number]
export type LocalStorageCleanSafeResult = OutputFor<'app.local_storage.clean_safe_environments'>
