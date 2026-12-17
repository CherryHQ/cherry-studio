import os from 'node:os'
import path from 'node:path'

import type { PluginStorageHandle } from '@cherrystudio/plugin-sdk/server'

import {
  DEFAULT_VCS_SETTINGS,
  VCS_SETTING_KEYS,
  type VcsPluginSettings,
  type WorktreeDeleteBranchDefault
} from '../settings'

export function normalizeBranchPrefix(raw: string): string {
  const trimmed = raw.trim().replace(/^\/+/, '')
  if (!trimmed) return ''
  return trimmed.endsWith('/') || trimmed.endsWith('-') ? trimmed : `${trimmed}/`
}

export function resolveWorktreesRoot(defaultRoot: string, configuredRoot: string): string {
  const trimmed = configuredRoot.trim()
  if (!trimmed) return defaultRoot
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return path.resolve(trimmed)
}

function parseDeleteBranchDefault(value: unknown): WorktreeDeleteBranchDefault {
  if (value === 'always' || value === 'never' || value === 'when-safe') return value
  return DEFAULT_VCS_SETTINGS.worktreeDeleteBranchDefault
}

/** Reads durable plugin settings from SQLite KV (`settings.<key>`). */
export async function readVcsSettings(storage?: PluginStorageHandle): Promise<VcsPluginSettings> {
  if (!storage) return DEFAULT_VCS_SETTINGS
  try {
    const entries = await storage.kv.list('settings.')
    const map = new Map(entries.map((entry) => [entry.key, entry.record.value]))
    const rawPrefix = map.get(`settings.${VCS_SETTING_KEYS.worktreeBranchPrefix}`)
    const rawRoot = map.get(`settings.${VCS_SETTING_KEYS.worktreeRootDir}`)
    const rawDelete = map.get(`settings.${VCS_SETTING_KEYS.worktreeDeleteBranchDefault}`)
    const rawInject = map.get(`settings.${VCS_SETTING_KEYS.gitInjectAgentContext}`)
    const rawGitPath = map.get(`settings.${VCS_SETTING_KEYS.gitExecutablePath}`)

    return {
      worktreeBranchPrefix:
        typeof rawPrefix === 'string' && rawPrefix.trim()
          ? normalizeBranchPrefix(rawPrefix)
          : DEFAULT_VCS_SETTINGS.worktreeBranchPrefix,
      worktreeRootDir: typeof rawRoot === 'string' ? rawRoot.trim() : DEFAULT_VCS_SETTINGS.worktreeRootDir,
      worktreeDeleteBranchDefault: parseDeleteBranchDefault(rawDelete),
      gitInjectAgentContext: typeof rawInject === 'boolean' ? rawInject : DEFAULT_VCS_SETTINGS.gitInjectAgentContext,
      gitExecutablePath: typeof rawGitPath === 'string' ? rawGitPath.trim() : DEFAULT_VCS_SETTINGS.gitExecutablePath
    }
  } catch {
    return DEFAULT_VCS_SETTINGS
  }
}
