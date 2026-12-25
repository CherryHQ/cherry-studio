import type { PluginStorageHandle } from '@cherrystudio/plugin-sdk/server'

export type WorktreeProjectMode = 'current' | 'worktree'

const WORKSPACE_ENTITY = 'workspace'
const WORKTREE_NAMESPACE = 'worktree'
const DEFAULT_MODE_KEY = 'defaultMode'

function parseMode(value: unknown): WorktreeProjectMode {
  const raw = typeof value === 'object' && value !== null ? (value as { mode?: unknown }).mode : value
  return raw === 'worktree' ? 'worktree' : 'current'
}

/** Reads the git plugin's per-project default workspace mode stored on the workspace entity. */
export async function readWorkspaceDefaultMode(
  storage: PluginStorageHandle,
  workspaceId: string
): Promise<WorktreeProjectMode> {
  const stored = await storage.entity
    .get<{ mode?: unknown }>(WORKSPACE_ENTITY, workspaceId, WORKTREE_NAMESPACE, DEFAULT_MODE_KEY)
    .catch(() => undefined)
  return parseMode(stored?.value)
}

/** Persists the git plugin's per-project default workspace mode on the workspace entity. */
export async function writeWorkspaceDefaultMode(
  storage: PluginStorageHandle,
  workspaceId: string,
  mode: WorktreeProjectMode
): Promise<WorktreeProjectMode> {
  const normalized = parseMode(mode)
  await storage.entity.set(WORKSPACE_ENTITY, workspaceId, WORKTREE_NAMESPACE, DEFAULT_MODE_KEY, {
    mode: normalized
  })
  return normalized
}
