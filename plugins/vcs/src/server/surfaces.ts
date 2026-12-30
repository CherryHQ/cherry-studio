import type { SurfaceDeclaration } from '@cherrystudio/plugin-sdk/server'

import { gitWorktreeId } from '../contract'

const catalogs = import.meta.glob<Record<string, string>>('../locales/*.json', { eager: true, import: 'default' })

export const surfaces: SurfaceDeclaration = {
  i18n: Object.fromEntries(
    Object.entries(catalogs).map(([path, labels]) => [path.slice(path.lastIndexOf('/') + 1, -5), labels])
  ),
  versionControl: {
    version: 1,
    header: { id: 'git-quick-actions', order: 10, labelKey: 'changes.quick.title' },
    summary: { id: 'git-changes', order: 5, labelKey: 'changes.title' },
    branch: { id: 'git-branch-status' },
    options: { id: 'worktree-options', provisionerId: gitWorktreeId },
    projectSettings: { id: 'worktree-project-settings' },
    clone: { id: 'git-clone', order: 10, labelKey: 'workspace.source.git_clone.label' },
    badge: {
      id: 'worktree',
      order: 10,
      labelKey: 'sidebar.badge.worktree.label',
      defaultVisible: false,
      provisionerId: gitWorktreeId
    },
    diff: { id: 'vcs.changes', order: 10 },
    statusTitleKey: 'settings.status.title'
  },
  settings: {
    titleKey: 'plugin.title',
    descriptionKey: 'plugin.description',
    schema: [
      {
        key: 'worktree.branchPrefix',
        type: 'string',
        sectionKey: 'settings.section.worktree',
        placement: 'local-storage',
        inputKind: 'code',
        labelKey: 'settings.worktree.branch_prefix.label',
        descriptionKey: 'settings.worktree.branch_prefix.description',
        placeholderKey: 'settings.worktree.branch_prefix.placeholder',
        defaultValue: 'cherry/'
      },
      {
        key: 'worktree.rootDir',
        type: 'string',
        sectionKey: 'settings.section.worktree',
        placement: 'local-storage',
        inputKind: 'directory',
        labelKey: 'settings.worktree.root_dir.label',
        descriptionKey: 'settings.worktree.root_dir.description',
        placeholderKey: 'settings.worktree.root_dir.placeholder',
        defaultValue: ''
      },
      {
        key: 'worktree.deleteBranchDefault',
        type: 'select',
        sectionKey: 'settings.section.worktree',
        placement: 'local-storage',
        labelKey: 'settings.worktree.delete_branch.label',
        descriptionKey: 'settings.worktree.delete_branch.description',
        defaultValue: 'when-safe',
        options: [
          { value: 'when-safe', labelKey: 'settings.worktree.delete_branch.when_safe' },
          { value: 'always', labelKey: 'settings.worktree.delete_branch.always' },
          { value: 'never', labelKey: 'settings.worktree.delete_branch.never' }
        ]
      },
      {
        key: 'worktree.startFromRemote',
        type: 'boolean',
        sectionKey: 'settings.section.worktree',
        placement: 'local-storage',
        labelKey: 'settings.worktree.start_from_remote.label',
        descriptionKey: 'settings.worktree.start_from_remote.description',
        defaultValue: false
      },
      {
        key: 'git.injectAgentContext',
        type: 'boolean',
        sectionKey: 'settings.section.git',
        labelKey: 'settings.git.inject_agent_context.label',
        descriptionKey: 'settings.git.inject_agent_context.description',
        defaultValue: true
      },
      {
        key: 'git.executablePath',
        type: 'string',
        sectionKey: 'settings.section.git',
        inputKind: 'path',
        labelKey: 'settings.git.executable_path.label',
        descriptionKey: 'settings.git.executable_path.description',
        placeholderKey: 'settings.git.executable_path.placeholder',
        defaultValue: ''
      }
    ]
  }
}
