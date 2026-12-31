import manifest from '../plugin.json' with { type: 'json' }

const reviewListView = manifest.extensions['com.cherryai.studio'].workers.views.find(
  (view) => view.id === 'pr-review-list'
)
if (!reviewListView) throw new Error('Missing pr-review-list worker view in plugin.json')

export const githubSlots = {
  setup: { titleKey: 'settings.status.title' },
  settings: { titleKey: 'plugin.title', descriptionKey: 'plugin.description' },
  inbox: {
    id: 'pr-review',
    titleKey: 'inbox.sidebar.title',
    order: 10
  },
  issues: {
    id: 'issues',
    titleKey: 'issues.sidebar.title',
    order: 20
  },
  header: {
    id: 'github-header-actions',
    labelKey: 'header.menu.aria_label'
  },
  summary: {
    id: 'github-pr-summary',
    viewId: reviewListView.id,
    labelKey: 'details.pr.list_title'
  },
  badge: {
    id: 'pr-status',
    order: 20,
    labelKey: 'sidebar.badge.pr_status.label',
    defaultVisible: false
  },
  workspace: {
    id: 'github-repo',
    order: 20,
    labelKey: 'workspace.source.github_repo.label'
  },
  panel: {
    id: 'github-pr',
    overview: { order: 40 },
    order: 40,
    titleKey: 'panel.title'
  }
} as const
