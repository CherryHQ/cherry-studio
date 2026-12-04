import type { PluginStorageHandle } from '@cherrystudio/plugin-sdk/server'

export type PrMergeMethod = 'squash' | 'merge' | 'rebase'

export interface GitHubPluginSettings {
  readonly ghExecutablePath: string
  readonly githubHost: string
  readonly prDefaultDraft: boolean
  readonly prDefaultMergeMethod: PrMergeMethod
  readonly agentInjectContext: boolean
}

export const GITHUB_SETTING_KEYS = {
  ghExecutablePath: 'gh.executablePath',
  githubHost: 'github.host',
  prDefaultDraft: 'pr.defaultDraft',
  prDefaultMergeMethod: 'pr.defaultMergeMethod',
  agentInjectContext: 'agent.injectContext'
} as const

export const DEFAULT_GITHUB_SETTINGS: GitHubPluginSettings = {
  ghExecutablePath: '',
  githubHost: 'github.com',
  prDefaultDraft: false,
  prDefaultMergeMethod: 'squash',
  agentInjectContext: true
}

function parseMergeMethod(value: unknown): PrMergeMethod {
  if (value === 'squash' || value === 'merge' || value === 'rebase') return value
  return DEFAULT_GITHUB_SETTINGS.prDefaultMergeMethod
}

export function normalizeGitHubHost(raw: string): string {
  const trimmed = raw
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
    .toLowerCase()
  return trimmed || DEFAULT_GITHUB_SETTINGS.githubHost
}

/** Reads durable plugin settings from SQLite KV (`settings.<key>`). */
export async function readGitHubSettings(storage?: PluginStorageHandle): Promise<GitHubPluginSettings> {
  if (!storage) return DEFAULT_GITHUB_SETTINGS
  try {
    const entries = await storage.kv.list('settings.')
    const map = new Map(entries.map((entry) => [entry.key, entry.record.value]))
    const rawGhPath = map.get(`settings.${GITHUB_SETTING_KEYS.ghExecutablePath}`)
    const rawHost = map.get(`settings.${GITHUB_SETTING_KEYS.githubHost}`)
    const rawDraft = map.get(`settings.${GITHUB_SETTING_KEYS.prDefaultDraft}`)
    const rawMerge = map.get(`settings.${GITHUB_SETTING_KEYS.prDefaultMergeMethod}`)
    const rawInject = map.get(`settings.${GITHUB_SETTING_KEYS.agentInjectContext}`)

    return {
      ghExecutablePath: typeof rawGhPath === 'string' ? rawGhPath.trim() : DEFAULT_GITHUB_SETTINGS.ghExecutablePath,
      githubHost: typeof rawHost === 'string' ? normalizeGitHubHost(rawHost) : DEFAULT_GITHUB_SETTINGS.githubHost,
      prDefaultDraft: typeof rawDraft === 'boolean' ? rawDraft : DEFAULT_GITHUB_SETTINGS.prDefaultDraft,
      prDefaultMergeMethod: parseMergeMethod(rawMerge),
      agentInjectContext: typeof rawInject === 'boolean' ? rawInject : DEFAULT_GITHUB_SETTINGS.agentInjectContext
    }
  } catch {
    return DEFAULT_GITHUB_SETTINGS
  }
}
