import type { SurfaceDeclaration } from '@cherrystudio/plugin-sdk/server'

import { gitWorktreeId } from '../contract'
import { versionControlEvents } from '../contract/events'
import { DEFAULT_VCS_SETTINGS, VCS_SETTING_KEYS } from './settings'

const catalogs = import.meta.glob<Record<string, string>>('../locales/*.json', { eager: true, import: 'default' })

export const surfaces: SurfaceDeclaration = {
  i18n: Object.fromEntries(
    Object.entries(catalogs).map(([path, labels]) => [path.slice(path.lastIndexOf('/') + 1, -5), labels])
  ),
  badge: {
    id: 'worktree',
    order: 10,
    labelKey: 'sidebar.badge.worktree.label',
    defaultVisible: false,
    icon: 'git-branch'
  },
  summary: { id: 'git-changes', icon: 'file-diff', order: 5, labelKey: 'changes.title' },
  versionControl: {
    version: 1,
    changeEvent: versionControlEvents.changes,
    branch: { id: 'git-branch-status' },
    options: { id: 'worktree-options', provisionerId: gitWorktreeId },
    projectSettings: { id: 'worktree-project-settings' },
    clone: {
      id: 'git-clone',
      progressEvent: versionControlEvents.clone,
      order: 10,
      labelKey: 'workspace.source.clone.label'
    },
    diff: {
      id: 'vcs.changes',
      order: 10,
      events: [versionControlEvents.changes, versionControlEvents.target, versionControlEvents.turn]
    },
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
        key: VCS_SETTING_KEYS.gitCommitPrompt,
        type: 'string',
        sectionKey: 'settings.section.git',
        inputKind: 'text',
        labelKey: 'settings.git.commit_prompt.label',
        descriptionKey: 'settings.git.commit_prompt.description',
        defaultValue: DEFAULT_VCS_SETTINGS.gitCommitPrompt
      },
      {
        key: VCS_SETTING_KEYS.gitAutoIndexMaintenance,
        type: 'select',
        sectionKey: 'settings.section.git',
        labelKey: 'settings.git.auto_index_maintenance.label',
        descriptionKey: 'settings.git.auto_index_maintenance.description',
        defaultValue: DEFAULT_VCS_SETTINGS.gitAutoIndexMaintenance,
        options: [
          {
            value: 'derived-indexes',
            labelKey: 'settings.git.auto_index_maintenance.derived_indexes'
          },
          {
            value: 'incremental-repack',
            labelKey: 'settings.git.auto_index_maintenance.incremental_repack'
          },
          {
            value: 'off',
            labelKey: 'settings.git.auto_index_maintenance.off'
          }
        ]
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
