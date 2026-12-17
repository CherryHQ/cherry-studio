export type WorktreeDeleteBranchDefault = 'when-safe' | 'always' | 'never'

export interface VcsPluginSettings {
  readonly worktreeBranchPrefix: string
  readonly worktreeRootDir: string
  readonly worktreeDeleteBranchDefault: WorktreeDeleteBranchDefault
  readonly gitInjectAgentContext: boolean
  readonly gitExecutablePath: string
}

export const VCS_SETTING_KEYS = {
  worktreeBranchPrefix: 'worktree.branchPrefix',
  worktreeRootDir: 'worktree.rootDir',
  worktreeDeleteBranchDefault: 'worktree.deleteBranchDefault',
  gitInjectAgentContext: 'git.injectAgentContext',
  gitExecutablePath: 'git.executablePath'
} as const

export const DEFAULT_VCS_SETTINGS: VcsPluginSettings = {
  worktreeBranchPrefix: 'cherry/',
  worktreeRootDir: '',
  worktreeDeleteBranchDefault: 'when-safe',
  gitInjectAgentContext: true,
  gitExecutablePath: ''
}
