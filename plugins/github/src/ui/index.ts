import { CircleDot, GitPullRequest } from 'lucide-react'

import { appLaunchpadPageSlot, defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'
import { agentRightPanelSlot, agentSessionDetailsSlot, agentSessionHeaderSlot } from '@cherrystudio/plugin-sdk/ui/agent'

import { githubPluginId } from '../identity'
import { DEFAULT_GITHUB_SETTINGS, GITHUB_SETTING_KEYS } from '../settings'
import githubPluginSvg from './assets/github-plugin.svg'
import launchpadIssuesSvg from './assets/launchpad-issues.svg'
import launchpadPrReviewSvg from './assets/launchpad-pr-review.svg'
import { clearAllGitHubUiCaches } from './githubDataCache'
import { GitHubHeaderControl } from './GitHubHeaderControl'
import { GitHubIssuesPage } from './GitHubIssuesPage'
import { GitHubLogoIcon } from './GitHubLogoIcon'
import { GitHubPrInboxPage } from './GitHubPrInboxPage'
import { GitHubPrRightPanel } from './GitHubPrRightPanel'
import { GITHUB_PR_PANEL_ID, GitHubPrSummarySection } from './GitHubPrSummarySection'
import { GitHubSettingsCard } from './GitHubSettingsCard'

const localeLoaders = Object.fromEntries(
  Object.entries(import.meta.glob<{ default: Record<string, string> }>('../locales/*.json')).map(([file, load]) => [
    file.slice(file.lastIndexOf('/') + 1, -'.json'.length),
    load
  ])
)

export const githubUiPlugin = defineUiPlugin({
  id: githubPluginId,
  icon: GitPullRequest,
  svgIcon: githubPluginSvg,
  i18n: {
    loaders: localeLoaders
  },
  settings: {
    titleKey: 'plugin.title',
    descriptionKey: 'plugin.description',
    icon: GitHubLogoIcon,
    svgIcon: githubPluginSvg,
    component: GitHubSettingsCard,
    componentPlacement: 'top',
    componentTitleKey: 'settings.status.title',
    schema: [
      {
        key: GITHUB_SETTING_KEYS.prDefaultDraft,
        type: 'boolean',
        sectionKey: 'settings.section.workflow',
        labelKey: 'settings.default_draft.label',
        descriptionKey: 'settings.default_draft.description',
        defaultValue: DEFAULT_GITHUB_SETTINGS.prDefaultDraft
      },
      {
        key: GITHUB_SETTING_KEYS.prDefaultMergeMethod,
        type: 'select',
        sectionKey: 'settings.section.workflow',
        labelKey: 'settings.default_merge.label',
        descriptionKey: 'settings.default_merge.description',
        defaultValue: DEFAULT_GITHUB_SETTINGS.prDefaultMergeMethod,
        options: [
          { value: 'squash', labelKey: 'settings.default_merge.squash' },
          { value: 'merge', labelKey: 'settings.default_merge.merge' },
          { value: 'rebase', labelKey: 'settings.default_merge.rebase' }
        ]
      },
      {
        key: GITHUB_SETTING_KEYS.agentInjectContext,
        type: 'boolean',
        sectionKey: 'settings.section.workflow',
        labelKey: 'settings.inject_context.label',
        descriptionKey: 'settings.inject_context.description',
        defaultValue: DEFAULT_GITHUB_SETTINGS.agentInjectContext
      },
      {
        key: GITHUB_SETTING_KEYS.githubHost,
        type: 'string',
        sectionKey: 'settings.section.connection',
        inputKind: 'code',
        labelKey: 'settings.host.label',
        descriptionKey: 'settings.host.description',
        placeholderKey: 'settings.host.placeholder',
        defaultValue: DEFAULT_GITHUB_SETTINGS.githubHost
      },
      {
        key: GITHUB_SETTING_KEYS.ghExecutablePath,
        type: 'string',
        sectionKey: 'settings.section.connection',
        inputKind: 'path',
        labelKey: 'settings.gh_path.label',
        descriptionKey: 'settings.gh_path.description',
        placeholderKey: 'settings.gh_path.placeholder',
        defaultValue: DEFAULT_GITHUB_SETTINGS.ghExecutablePath
      }
    ]
  },
  setup(ctx) {
    ctx.slots.register(appLaunchpadPageSlot, {
      id: 'pr-review',
      titleKey: 'inbox.sidebar.title',
      icon: GitPullRequest,
      svgIcon: launchpadPrReviewSvg,
      order: 10,
      component: GitHubPrInboxPage
    })
    ctx.slots.register(appLaunchpadPageSlot, {
      id: 'issues',
      titleKey: 'issues.sidebar.title',
      icon: CircleDot,
      svgIcon: launchpadIssuesSvg,
      order: 20,
      component: GitHubIssuesPage
    })
    ctx.slots.register(agentSessionHeaderSlot, {
      id: 'github-header-actions',
      component: GitHubHeaderControl
    })
    ctx.slots.register(agentSessionDetailsSlot, {
      id: 'github-pr-summary',
      component: GitHubPrSummarySection
    })
    ctx.slots.register(agentRightPanelSlot, {
      id: GITHUB_PR_PANEL_ID,
      order: 40,
      icon: GitPullRequest,
      titleKey: 'panel.title',
      widthPreset: 'inspector',
      resolve: (scope) => {
        if (!scope.workspacePath) return null
        return {
          instanceKey: `github-pr:${scope.workspacePath}`,
          readiness: 'ready',
          canMaximize: true
        }
      },
      component: GitHubPrRightPanel
    })
    ctx.onCacheCleared(() => clearAllGitHubUiCaches())
    ctx.onDispose(() => clearAllGitHubUiCaches())
  }
})
