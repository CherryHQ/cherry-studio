import { CircleDot, GitBranch, GitPullRequest } from 'lucide-react'

import { appLaunchpadPageSlot, defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'
import {
  agentRightPanelSlot,
  agentSessionDetailsSlot,
  agentSessionHeaderSlot,
  agentSessionSidebarBadgeSlot,
  agentWorkspaceSourceSlot
} from '@cherrystudio/plugin-sdk/ui/agent'

import { pluginIdentity } from '../identity'
import { reviewSettings } from '../review'
import githubPluginSvg from './assets/github-plugin.svg'
import launchpadIssuesSvg from './assets/launchpad-issues.svg'
import launchpadPrReviewSvg from './assets/launchpad-pr-review.svg'
import { clearAllGitHubUiCaches } from './githubDataCache'
import { GitHubHeaderControl } from './GitHubHeaderControl'
import { GitHubIssuesPage } from './GitHubIssuesPage'
import { GitHubLogoIcon } from './GitHubLogoIcon'
import { GitHubPrInboxPage } from './GitHubPrInboxPage'
import { GitHubPrRightPanel } from './GitHubPrRightPanel'
import { GitHubPrSidebarBadge } from './GitHubPrSidebarBadge'
import { GITHUB_PR_PANEL_ID, GitHubPrSummarySection } from './GitHubPrSummarySection'
import { GitHubRepoWorkspaceSource } from './GitHubRepoWorkspaceSource'
import { GitHubSettingsCard } from './GitHubSettingsCard'

const localeLoaders = Object.fromEntries(
  Object.entries(import.meta.glob<{ default: Record<string, string> }>('../locales/*.json')).map(([file, load]) => [
    file.slice(file.lastIndexOf('/') + 1, -'.json'.length),
    load
  ])
)

export const githubUiPlugin = defineUiPlugin({
  ...pluginIdentity,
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
    schema: reviewSettings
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
      labelKey: 'header.menu.aria_label',
      icon: GitBranch,
      component: GitHubHeaderControl
    })
    ctx.slots.register(agentSessionDetailsSlot, {
      id: 'github-pr-summary',
      labelKey: 'details.pr.list_title',
      icon: GitPullRequest,
      component: GitHubPrSummarySection
    })
    ctx.slots.register(agentSessionSidebarBadgeSlot, {
      id: 'pr-status',
      order: 20,
      labelKey: 'sidebar.badge.pr_status.label',
      icon: GitPullRequest,
      defaultVisible: false,
      component: GitHubPrSidebarBadge
    })
    ctx.slots.register(agentWorkspaceSourceSlot, {
      id: 'github-repo',
      order: 20,
      labelKey: 'workspace.source.github_repo.label',
      icon: GitHubLogoIcon,
      svgIcon: githubPluginSvg,
      component: GitHubRepoWorkspaceSource
    })
    ctx.slots.register(agentRightPanelSlot, {
      id: GITHUB_PR_PANEL_ID,
      overview: { order: 40 },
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

export default githubUiPlugin
