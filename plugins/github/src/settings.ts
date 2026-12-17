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
