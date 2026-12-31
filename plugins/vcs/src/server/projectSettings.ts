import type { PluginStorageHandle } from '@cherrystudio/plugin-sdk/server'

export type WorktreeProjectMode = 'current' | 'worktree'

export interface WorktreeProjectDefaultBase {
  readonly baseRef?: string
  readonly fetchRemote?: string
  readonly fetchRef?: string
  readonly preferRemote?: boolean
}

export interface WorktreeProjectSettings {
  readonly mode: WorktreeProjectMode
  readonly defaultBase?: WorktreeProjectDefaultBase
}

const WORKSPACE_ENTITY = 'workspace'
const WORKTREE_NAMESPACE = 'worktree'
const DEFAULT_MODE_KEY = 'defaultMode'

function parseMode(value: unknown): WorktreeProjectMode {
  const raw = typeof value === 'object' && value !== null ? (value as { mode?: unknown }).mode : value
  return raw === 'worktree' ? 'worktree' : 'current'
}

export function normalizeDefaultBase(value: unknown): WorktreeProjectDefaultBase | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const baseRef = typeof record.baseRef === 'string' && record.baseRef.trim() ? record.baseRef.trim() : undefined
  const fetchRemote =
    typeof record.fetchRemote === 'string' && record.fetchRemote.trim() ? record.fetchRemote.trim() : undefined
  const fetchRef = typeof record.fetchRef === 'string' && record.fetchRef.trim() ? record.fetchRef.trim() : undefined
  const preferRemote = typeof record.preferRemote === 'boolean' ? record.preferRemote : undefined
  const normalized: WorktreeProjectDefaultBase = {
    ...(baseRef ? { baseRef } : {}),
    ...(fetchRemote && fetchRef ? { fetchRemote, fetchRef } : {}),
    ...(preferRemote !== undefined ? { preferRemote } : {})
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined
}

function parseProjectSettings(value: unknown): WorktreeProjectSettings {
  const mode = parseMode(value)
  const defaultBase =
    typeof value === 'object' && value !== null
      ? normalizeDefaultBase((value as { defaultBase?: unknown }).defaultBase)
      : undefined
  return defaultBase ? { mode, defaultBase } : { mode }
}

async function readWorkspaceProjectSettingsStrict(
  storage: PluginStorageHandle,
  workspaceId: string
): Promise<WorktreeProjectSettings> {
  const stored = await storage.entity.get<unknown>(WORKSPACE_ENTITY, workspaceId, WORKTREE_NAMESPACE, DEFAULT_MODE_KEY)
  return parseProjectSettings(stored?.value)
}

/** Reads the git plugin's per-project workspace defaults (mode + remembered worktree base). */
export async function readWorkspaceProjectSettings(
  storage: PluginStorageHandle,
  workspaceId: string
): Promise<WorktreeProjectSettings> {
  return readWorkspaceProjectSettingsStrict(storage, workspaceId).catch(() => parseProjectSettings(undefined))
}

/** Reads the git plugin's per-project default workspace mode stored on the workspace entity. */
export async function readWorkspaceDefaultMode(
  storage: PluginStorageHandle,
  workspaceId: string
): Promise<WorktreeProjectMode> {
  return (await readWorkspaceProjectSettings(storage, workspaceId)).mode
}

/** Persists the git plugin's per-project default workspace mode while preserving any remembered worktree base. */
export async function writeWorkspaceDefaultMode(
  storage: PluginStorageHandle,
  workspaceId: string,
  mode: WorktreeProjectMode
): Promise<WorktreeProjectMode> {
  const existing = await readWorkspaceProjectSettingsStrict(storage, workspaceId)
  const normalized = parseMode(mode)
  await storage.entity.set(WORKSPACE_ENTITY, workspaceId, WORKTREE_NAMESPACE, DEFAULT_MODE_KEY, {
    mode: normalized,
    ...(existing.defaultBase ? { defaultBase: existing.defaultBase } : {})
  })
  return normalized
}

/** Persists the per-project remembered worktree base ref and remote preference without changing the mode. */
export async function writeWorkspaceDefaultBase(
  storage: PluginStorageHandle,
  workspaceId: string,
  defaultBase: WorktreeProjectDefaultBase | undefined
): Promise<WorktreeProjectDefaultBase | undefined> {
  const existing = await readWorkspaceProjectSettingsStrict(storage, workspaceId)
  const normalized = normalizeDefaultBase(defaultBase)
  await storage.entity.set(WORKSPACE_ENTITY, workspaceId, WORKTREE_NAMESPACE, DEFAULT_MODE_KEY, {
    mode: existing.mode,
    ...(normalized ? { defaultBase: normalized } : {})
  })
  return normalized
}
