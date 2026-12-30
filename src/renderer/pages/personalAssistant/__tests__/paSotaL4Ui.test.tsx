import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'

import { CodeStyleProvider } from '@renderer/components/CodeStyleProvider'
import type { DiffReviewPanelProps } from '@renderer/components/diff/DiffReviewPanel'
import { dataApiService } from '@renderer/data/DataApiService'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import en from '@renderer/i18n/locales/en-us.json'
import { ipcApi } from '@renderer/ipc'
import type { PlanCardData } from '@shared/data/api/schemas/paSchedules'
import type { PaSettings, UpdatePaSettings } from '@shared/data/api/schemas/paSettings'
import type { AssistantEntry, PaEventSubscriptionItem, WorkCardData } from '@shared/data/api/schemas/personalAssistant'

import type { PersonalAssistantComposerProps } from '../PersonalAssistantComposer'
import PersonalAssistantPage from '../PersonalAssistantPage'
import { PlanCard } from '../PlanCard'
import { AssistantSettingsDialog } from '../SharedAssistantSettings'

const { capturedDiffProps, openFilePreview } = vi.hoisted(() => ({
  capturedDiffProps: { current: null as DiffReviewPanelProps | null },
  openFilePreview: vi.fn()
}))

vi.mock('@renderer/components/FilePreview', () => ({
  useOpenFilePreviewTab: () => openFilePreview
}))

vi.mock('virtua', () => import('./conversationVirtualizer'))
vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useDataApi')

vi.mock('@renderer/components/diff/LazyDiffReviewPanel', () => ({
  LazyDiffReviewPanel: (props: DiffReviewPanelProps) => {
    capturedDiffProps.current = props
    return (
      <div data-testid="mock-diff-review-panel">
        <span>{props.scope.workspacePath}</span>
        <span>{props.targetRequest?.target?.kind === 'scope' ? props.targetRequest.target.scopeId : ''}</span>
        <span>{props.targetRequest?.target?.filePath ?? ''}</span>
        <button
          type="button"
          onClick={() =>
            props.onLineComment?.('src/auth.ts', {
              coordinateSpace: 'file',
              side: 'additions',
              startLine: 12,
              endLine: 15,
              lines: 'const token = verify()',
              comment: 'Handle expired token cleanly'
            })
          }>
          Add diff comment
        </button>
      </div>
    )
  }
}))

vi.mock('../PersonalAssistantComposer', () => ({
  default: ({ onSubmit, topContent, prefill, disabled }: PersonalAssistantComposerProps) => (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        void onSubmit([{ type: 'text', text: String(new FormData(e.currentTarget).get('draft')) }])
      }}>
      {topContent}
      <input key={prefill?.id ?? 'empty'} name="draft" aria-label="Message" defaultValue={prefill?.text ?? ''} />
      <button type="submit" disabled={disabled}>
        Send
      </button>
    </form>
  )
}))

const i18n = createInstance()
beforeAll(async () => {
  window.scrollTo = vi.fn()
  HTMLElement.prototype.hasPointerCapture ??= () => false
  HTMLElement.prototype.setPointerCapture ??= () => {}
  HTMLElement.prototype.releasePointerCapture ??= () => {}
  HTMLElement.prototype.scrollIntoView ??= () => {}
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
})

afterEach(() => {
  cleanup()
  capturedDiffProps.current = null
  vi.restoreAllMocks()
})

async function renderPage({
  entries = [],
  work = [],
  workspaces = [],
  settings = { mcps: [], knowledgeBaseIds: [], disabledTools: [], permissionMode: 'auto', skills: [] },
  ipcHandler
}: {
  entries?: AssistantEntry[]
  work?: WorkCardData[]
  workspaces?: Array<{ id: string; name: string }>
  settings?: PaSettings
  ipcHandler?: (route: string, input: unknown) => unknown
}) {
  MockUsePreferenceUtils.setPreferenceValue('feature.personal_assistant.model_id', 'p::chat')
  MockUsePreferenceUtils.setPreferenceValue('chat.message.style', 'bubble')
  MockUsePreferenceUtils.setPreferenceValue('chat.message.show_header', true)
  MockDataApiUtils.resetMocks()
  MockDataApiUtils.setCustomResponse('/pa/scopes/ensure', 'POST', { agentId: 'pa', mainSessionId: 'root' })
  const reads: Record<string, unknown> = {
    '/pa/conversation': { entries, work },
    '/pa/settings': settings,
    '/pa/scopes': [],
    '/agent-channels': [],
    '/agent-workspaces': workspaces,
    '/agents/pa': { id: 'pa', type: 'pi-durable', name: 'Personal Assistant', model: 'p::chat', configuration: {} },
    '/models/p::chat': {
      id: 'p::chat',
      modelId: 'chat',
      name: 'Agent model',
      providerId: 'p',
      isEnabled: true,
      capabilities: []
    },
    '/providers': [],
    '/mcp-servers': { items: [], total: 0 },
    ...Object.fromEntries(work.map(({ workRef }) => [`/pa/works/${workRef}/process`, { delivered: false, runs: [] }])),
    ...Object.fromEntries(work.map(({ workRef }) => [`/pa/works/${workRef}/model`, { source: 'worker', model: null }]))
  }
  vi.mocked(dataApiService.get).mockImplementation(async (path) => {
    if (!(path in reads)) throw new Error('Unexpected GET ' + path)
    return reads[path] as never
  })
  const ipcSpy = vi.spyOn(ipcApi, 'request').mockImplementation(async (route, input) => {
    if (ipcHandler) {
      const handled = await ipcHandler(route, input)
      if (handled !== undefined) return handled
    }
    if (route === 'ai.personal_assistant.approvals.list') return []
    return { mode: 'accepted' }
  })

  const root = createRootRoute()
  const paRoute = createRoute({
    getParentRoute: () => root,
    path: '/app/personal-assistant',
    component: PersonalAssistantPage,
    validateSearch: (search: Record<string, unknown>) => ({ workRef: search.workRef as string | undefined })
  })
  const router = createRouter({
    routeTree: root.addChildren([paRoute]),
    history: createMemoryHistory({ initialEntries: ['/app/personal-assistant'] })
  })
  await router.load()
  const { Wrapper } = createSWRTestWrapper()
  render(
    <I18nextProvider i18n={i18n}>
      <Wrapper>
        <CodeStyleProvider>
          <RouterProvider router={router} />
        </CodeStyleProvider>
      </Wrapper>
    </I18nextProvider>
  )
  return { user: userEvent.setup(), ipcSpy, reads }
}

it('renders a 1-line morning brief row, opens brief details in the sidebar, and jumps to Quiet Hours settings', async () => {
  const briefAttachment = {
    fileEntryId: 'file-brief-1',
    name: 'nightly-report.pdf',
    mediaType: 'application/pdf'
  }
  const briefEntry: AssistantEntry = {
    id: 'brief-1',
    kind: 'notice',
    text: 'Overnight summary',
    createdAt: Date.parse('2026-12-28T08:30:00Z'),
    attachments: [briefAttachment],
    briefItems: [
      {
        id: 'item-1',
        title: 'CI monitor',
        text: 'Nightly build passed on main',
        attachments: [briefAttachment],
        createdAt: Date.parse('2026-12-28T02:15:00Z')
      },
      {
        id: 'item-2',
        title: 'PR digest',
        text: '2 PRs approved overnight',
        createdAt: Date.parse('2026-12-28T06:00:00Z')
      }
    ]
  }
  const { user, ipcSpy } = await renderPage({
    entries: [briefEntry],
    ipcHandler: (route) => {
      if (route === 'file.get_physical_path') return '/tmp/nightly-report.pdf'
      return undefined
    }
  })
  openFilePreview.mockClear()

  const rowButton = await screen.findByRole('button', {
    name: /Morning brief: 2 updates collected during quiet hours/
  })
  expect(rowButton).toHaveTextContent(en['personal_assistant.brief.view_details'])

  await user.click(rowButton)
  const sidebar = await screen.findByRole('complementary', { name: en['personal_assistant.brief.panel_title'] })
  await waitFor(() => expect(sidebar).toBeVisible())
  expect(within(sidebar).getByText('CI monitor')).toBeVisible()
  expect(within(sidebar).getByText('Nightly build passed on main')).toBeVisible()
  const attachmentButton = within(sidebar).getByRole('button', { name: /nightly-report\.pdf/ })
  expect(attachmentButton).toBeVisible()
  await user.click(attachmentButton)
  await waitFor(() => expect(ipcSpy).toHaveBeenCalledWith('file.get_physical_path', { id: 'file-brief-1' }))
  await waitFor(() => expect(openFilePreview).toHaveBeenCalledWith('/tmp/nightly-report.pdf', 'nightly-report.pdf'))
  expect(within(sidebar).getByText('PR digest')).toBeVisible()
  expect(within(sidebar).getByText('2 PRs approved overnight')).toBeVisible()

  await user.click(within(sidebar).getByRole('button', { name: en['personal_assistant.brief.adjust_settings'] }))
  const dialog = await screen.findByRole('dialog', { name: en['personal_assistant.shared_settings.title'] })
  expect(within(dialog).getByRole('tab', { name: en['personal_assistant.quiet_hours.tab'] })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  expect(within(dialog).getByRole('switch', { name: en['personal_assistant.quiet_hours.title'] })).toBeVisible()
})

it('handles worktree changes, conflict rebase prefill, safe release, and docked diff review with line comments', async () => {
  const work: WorkCardData = {
    workRef: 'work-wt-1',
    workspaceId: 'ws-main',
    revision: 3,
    title: 'Implement auth guard',
    owner: 'Coder',
    status: 'completed',
    artifacts: [],
    createdAt: 500,
    worktree: {
      environmentId: 'env-1',
      sessionId: 'sess-wt-1',
      path: '/tmp/wt-auth',
      repoRoot: '/tmp/repo',
      branch: 'refs/heads/feat/auth-guard',
      baseRef: 'refs/heads/main',
      releasedAt: null
    }
  }
  const { user, ipcSpy } = await renderPage({
    entries: [{ id: 'm1', kind: 'input', text: 'Build auth guard', attachments: [], createdAt: 300 }],
    work: [work],
    workspaces: [{ id: 'ws-main', name: 'Cherry Studio' }],
    ipcHandler: (route) => {
      if (route === 'ai.personal_assistant.worktree.summary') {
        return {
          branch: 'refs/heads/feat/auth-guard',
          baseRef: 'refs/heads/main',
          files: [
            { path: 'src/auth.ts', kind: 'modified', additions: 18, deletions: 4, binary: false },
            { path: 'src/auth.test.ts', kind: 'added', additions: 42, deletions: 1, binary: false }
          ],
          aheadCommits: 2,
          hasUncommitted: false
        }
      }
      if (route === 'ai.personal_assistant.worktree.merge') {
        return { status: 'conflict', conflictFiles: ['src/auth.ts'] }
      }
      if (route === 'ai.personal_assistant.worktree.inspect_release') {
        return {
          available: true,
          inUse: false,
          pluginId: 'vcs',
          risks: [{ messageKey: 'Unmerged commits will be lost' }],
          options: [{ id: 'deleteBranch', labelKey: 'Delete local branch', defaultChecked: true }]
        }
      }
      if (route === 'ai.personal_assistant.worktree.release') {
        return undefined
      }
      return undefined
    }
  })

  // Single-workspace conversation omits the redundant workspace label on the chat row.
  const workRow = await screen.findByRole('article', { name: 'Implement auth guard' })
  expect(within(workRow).queryByText('Cherry Studio')).not.toBeInTheDocument()

  await user.click(within(workRow).getByRole('button', { name: /^Implement auth guard/ }))
  const details = await screen.findByRole('complementary', { name: 'Implement auth guard' })
  await waitFor(() => expect(details).toBeVisible())
  expect(await within(details).findByText('feat/auth-guard → main')).toBeVisible()
  expect(within(details).getByText('+60')).toBeVisible()
  expect(within(details).getByText('-5')).toBeVisible()
  expect(within(details).getByRole('button', { name: /src\/auth\.ts/ })).toBeVisible()

  // Merge conflict shows conflict files and prefills the rebase prompt on action click.
  await user.click(within(details).getByRole('button', { name: en['personal_assistant.worktree.merge_local'] }))
  expect(await within(details).findByText(en['personal_assistant.worktree.merge_conflict'])).toBeVisible()
  await user.click(within(details).getByRole('button', { name: en['personal_assistant.worktree.rebase_with_worker'] }))
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(
    en['personal_assistant.worktree.rebase_prompt'].replace('{{files}}', 'src/auth.ts')
  )

  // Clicking a changed file opens Cherry's docked DiffReviewPanel with maximize enabled and forwards line comments.
  await user.click(within(details).getByRole('button', { name: /src\/auth\.ts/ }))
  const diffPanel = await within(details).findByTestId('mock-diff-review-panel')
  expect(diffPanel).toHaveTextContent('/tmp/wt-auth')
  expect(diffPanel).toHaveTextContent('vcs:target:main')
  expect(diffPanel).toHaveTextContent('src/auth.ts')
  expect(capturedDiffProps.current?.scope).toEqual({
    sessionId: 'sess-wt-1',
    workspaceId: 'ws-main',
    workspacePath: '/tmp/wt-auth',
    isStreaming: false
  })
  expect(within(details).getByRole('button', { name: en['common.maximize'] })).toBeVisible()

  await user.click(within(diffPanel).getByRole('button', { name: 'Add diff comment' }))
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(
    'src/auth.ts:12-15: Handle expired token cleanly'
  )

  // Returning to work closes Diff Review and restores normal Work Detail.
  await user.click(within(details).getByRole('button', { name: en['personal_assistant.worktree.back_to_work'] }))
  expect(within(details).queryByTestId('mock-diff-review-panel')).not.toBeInTheDocument()
  expect(within(details).queryByRole('button', { name: en['common.maximize'] })).not.toBeInTheDocument()

  // Safe release inspects risks/options and confirms release with confirmedRisks.
  await user.click(within(details).getByRole('button', { name: en['personal_assistant.worktree.release'] }))
  expect(await within(details).findByText('Unmerged commits will be lost')).toBeVisible()
  const deleteBranchCheckbox = within(details).getByRole('checkbox', { name: 'Delete local branch' })
  expect(deleteBranchCheckbox).toBeChecked()
  await user.click(within(details).getByRole('button', { name: en['personal_assistant.worktree.release_confirm'] }))
  await waitFor(() =>
    expect(ipcSpy).toHaveBeenCalledWith('ai.personal_assistant.worktree.release', {
      workRef: 'work-wt-1',
      keepFiles: false,
      force: true,
      options: { deleteBranch: true },
      confirmedRisks: [{ messageKey: 'Unmerged commits will be lost' }]
    })
  )
})

it('renders PlanCard wakeup receipt history (up to 5 runs) and saves notifyDuringQuietHours', async () => {
  const user = userEvent.setup()
  const ipcSpy = vi.spyOn(ipcApi, 'request').mockResolvedValue(null)
  const plan: PlanCardData = {
    id: 'plan-1',
    owner: 'global',
    revision: 1,
    execution: 'coordinate',
    sources: [],
    timezone: 'UTC',
    trigger: { kind: 'cron', expr: '0 9 * * *', timezone: 'UTC' },
    awareness: 'wake',
    delivery: 'always',
    instruction: 'Check production alerts',
    notifyDuringQuietHours: false,
    nextRun: '2027-01-18T09:00:00.000Z',
    queuedCount: 0,
    runningCount: 0,
    missedCount: 0,
    state: 'active',
    actions: ['edit'],
    recentRuns: [
      { id: 'r1', at: Date.parse('2026-12-28T09:00:00Z'), outcome: 'dispatched_work', workRef: 'w-101' },
      { id: 'r2', at: Date.parse('2026-12-27T09:00:00Z'), outcome: 'quiet_hours' },
      { id: 'r3', at: Date.parse('2026-12-26T09:00:00Z'), outcome: 'no_change' },
      { id: 'r4', at: Date.parse('2026-12-25T09:00:00Z'), outcome: 'notified' },
      { id: 'r5', at: Date.parse('2026-12-24T09:00:00Z'), outcome: 'failed', summary: 'Timeout' }
    ]
  }
  const { Wrapper } = createSWRTestWrapper()
  render(
    <I18nextProvider i18n={i18n}>
      <Wrapper>
        <PlanCard plan={plan} onRefresh={async () => {}} />
      </Wrapper>
    </I18nextProvider>
  )

  expect(screen.getByText(en['personal_assistant.plan.receipt.dispatched_work'])).toBeVisible()
  expect(screen.getByText('#w-101')).toBeVisible()
  expect(screen.queryByText(en['personal_assistant.plan.receipt.quiet_hours'])).not.toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: en['personal_assistant.plan.receipt.history'] }))
  expect(screen.getByText(en['personal_assistant.plan.receipt.quiet_hours'])).toBeVisible()
  expect(screen.getByText(en['personal_assistant.plan.receipt.no_change'])).toBeVisible()
  expect(screen.getByText(en['personal_assistant.plan.receipt.notified'])).toBeVisible()
  expect(screen.getByText(en['personal_assistant.plan.receipt.failed'])).toBeVisible()
  expect(screen.getByText('Timeout')).toBeVisible()

  await user.click(screen.getByRole('button', { name: en['common.edit'] }))
  const dialog = await screen.findByRole('dialog', { name: en['personal_assistant.plan.edit'] })
  const checkbox = within(dialog).getByRole('checkbox', {
    name: en['personal_assistant.plan.notify_during_quiet_hours']
  })
  expect(checkbox).not.toBeChecked()
  await user.click(checkbox)
  await user.click(within(dialog).getByRole('button', { name: en['common.save'] }))

  await waitFor(() =>
    expect(ipcSpy).toHaveBeenCalledWith('ai.pa.schedule.change', {
      id: 'plan-1',
      expectedRevision: 1,
      action: 'edit',
      patch: { notifyDuringQuietHours: true }
    })
  )
})

it('renders Memory and Quiet Hours tabs in SharedAssistantSettings and persists quietHours updates', async () => {
  const user = userEvent.setup()
  let currentSettings: PaSettings = {
    mcps: [],
    knowledgeBaseIds: [],
    disabledTools: [],
    permissionMode: 'auto',
    skills: [],
    quietHours: { enabled: false, start: '23:00', end: '08:30' }
  }
  MockDataApiUtils.resetMocks()
  vi.mocked(dataApiService.get).mockImplementation(async (path) => {
    if (path === '/pa/settings') return currentSettings as never
    if (path === '/mcp-servers') return { items: [], total: 0 } as never
    throw new Error('Unexpected GET ' + path)
  })
  const patchSpy = vi.mocked(dataApiService.patch).mockImplementation(async (path, options) => {
    if (path !== '/pa/settings') throw new Error('Unexpected PATCH ' + path)
    const body = (options as { body: UpdatePaSettings }).body
    currentSettings = { ...currentSettings, ...body }
    return currentSettings as never
  })
  const ipcSpy = vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
    if (route === 'agent.memory.read') {
      return {
        files: [
          {
            key: 'soul',
            name: 'SOUL.md',
            exists: true,
            content: 'Be concise',
            version: 'v1',
            truncated: false,
            updatedAt: null
          },
          { key: 'user', name: 'USER.md', exists: true, content: '', version: 'v1', truncated: false, updatedAt: null },
          { key: 'fact', name: 'FACT.md', exists: true, content: '', version: 'v1', truncated: false, updatedAt: null },
          {
            key: 'journal',
            name: 'JOURNAL.md',
            exists: true,
            content: '',
            version: 'v1',
            truncated: false,
            updatedAt: null
          }
        ]
      }
    }
    return undefined
  })

  const { Wrapper } = createSWRTestWrapper()
  render(
    <I18nextProvider i18n={i18n}>
      <Wrapper>
        <AssistantSettingsDialog open onOpenChange={() => {}} agentId="pa-global" />
      </Wrapper>
    </I18nextProvider>
  )

  const dialog = await screen.findByRole('dialog', { name: en['personal_assistant.shared_settings.title'] })
  await user.click(
    await within(dialog).findByRole('tab', { name: en['personal_assistant.shared_settings.memory_tab'] })
  )
  expect(within(dialog).getByText(en['personal_assistant.shared_settings.memory_hint'])).toBeVisible()
  await waitFor(() => expect(ipcSpy).toHaveBeenCalledWith('agent.memory.read', { agentId: 'pa-global' }))

  await user.click(within(dialog).getByRole('tab', { name: en['personal_assistant.quiet_hours.tab'] }))
  const toggle = within(dialog).getByRole('switch', { name: en['personal_assistant.quiet_hours.title'] })
  expect(toggle).not.toBeChecked()
  const startInput = within(dialog).getByLabelText(en['trace.startTime'])
  const endInput = within(dialog).getByLabelText(en['trace.endTime'])
  expect(startInput).toBeDisabled()
  expect(endInput).toBeDisabled()

  await user.click(toggle)
  expect(startInput).toBeEnabled()
  fireEvent.change(startInput, { target: { value: '22:30' } })
  fireEvent.change(endInput, { target: { value: '07:30' } })
  await user.click(within(dialog).getByRole('button', { name: en['common.save'] }))

  await waitFor(() =>
    expect(patchSpy).toHaveBeenCalledWith('/pa/settings', {
      body: { quietHours: { enabled: true, start: '22:30', end: '07:30' } }
    })
  )
})

it('handles worktree Create PR created banner, fallback composer prefill, and no_commits notice', async () => {
  const work: WorkCardData = {
    workRef: 'work-pr-1',
    workspaceId: 'ws-main',
    revision: 2,
    title: 'Add PR flow',
    owner: 'Coder',
    status: 'completed',
    artifacts: [],
    createdAt: 500,
    worktree: {
      environmentId: 'env-pr-1',
      sessionId: 'sess-pr-1',
      path: '/tmp/wt-pr',
      repoRoot: '/tmp/repo',
      branch: 'refs/heads/feat/pr-flow',
      baseRef: 'refs/heads/main',
      releasedAt: null
    }
  }
  const createPrResponses: Array<Record<string, unknown>> = [
    { status: 'no_commits' },
    { status: 'fallback_needed', reason: 'gh CLI is not authenticated' },
    { status: 'created', url: 'https://github.com/org/repo/pull/42', number: 42 }
  ]
  const { user, ipcSpy } = await renderPage({
    entries: [{ id: 'm1', kind: 'input', text: 'Build PR flow', attachments: [], createdAt: 300 }],
    work: [work],
    workspaces: [{ id: 'ws-main', name: 'Cherry Studio' }],
    ipcHandler: (route) => {
      if (route === 'ai.personal_assistant.worktree.summary') {
        return {
          branch: 'refs/heads/feat/pr-flow',
          baseRef: 'refs/heads/main',
          files: [{ path: 'src/pr.ts', kind: 'added', additions: 20, deletions: 0, binary: false }],
          aheadCommits: 1,
          hasUncommitted: false
        }
      }
      if (route === 'ai.personal_assistant.worktree.create_pr') {
        return createPrResponses.shift()
      }
      if (route === 'system.shell.open_external_website') {
        return undefined
      }
      return undefined
    }
  })

  const workRow = await screen.findByRole('article', { name: 'Add PR flow' })
  await user.click(within(workRow).getByRole('button', { name: /^Add PR flow/ }))
  const details = await screen.findByRole('complementary', { name: 'Add PR flow' })
  await waitFor(() => expect(details).toBeVisible())

  const createPrButton = within(details).getByRole('button', { name: en['personal_assistant.worktree.create_pr'] })

  // 1. no_commits displays the dedicated notice.
  await user.click(createPrButton)
  expect(await within(details).findByText(en['personal_assistant.worktree.pr_no_commits'])).toBeVisible()

  // 2. fallback_needed shows the reason and prefills the composer with the fallback prompt.
  await user.click(createPrButton)
  expect(await within(details).findByText('gh CLI is not authenticated')).toBeVisible()
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(
    en['personal_assistant.worktree.pr_fallback_prompt']
      .replace('{{branch}}', 'feat/pr-flow')
      .replace('{{baseRef}}', 'main')
  )

  // 3. created renders a clickable PR #42 banner that opens externally.
  await user.click(createPrButton)
  const prLink = await within(details).findByRole('link', { name: 'PR #42' })
  expect(prLink).toHaveAttribute('href', 'https://github.com/org/repo/pull/42')
  expect(within(details).getByText(en['personal_assistant.worktree.pr_created'])).toBeVisible()
  await user.click(prLink)
  expect(ipcSpy).toHaveBeenCalledWith('system.shell.open_external_website', 'https://github.com/org/repo/pull/42')
})

it('manages MCP event subscriptions in SharedAssistantSettings Channels tab', async () => {
  const user = userEvent.setup()
  let subscriptions: PaEventSubscriptionItem[] = [
    {
      id: 'sub-gh-1',
      serverId: 'srv-github',
      serverName: 'GitHub MCP',
      eventType: 'pull_request.opened',
      enabled: true,
      notifyDuringQuietHours: false,
      receipt: {
        lastTriggeredAt: Date.parse('2026-12-28T07:15:00Z'),
        lastOutcome: 'notified',
        notifiedCount: 3,
        quietHoursCount: 1,
        suppressedCount: 0
      },
      createdAt: Date.parse('2026-12-20T00:00:00Z')
    }
  ]
  MockDataApiUtils.resetMocks()
  vi.mocked(dataApiService.get).mockImplementation(async (path) => {
    if (path === '/pa/settings') {
      return { mcps: [], knowledgeBaseIds: [], disabledTools: [], permissionMode: 'auto', skills: [] } as never
    }
    if (path === '/mcp-servers') return { items: [], total: 0 } as never
    if (path === '/agent-channels') return [] as never
    if (path === '/pa/event-subscriptions') return subscriptions as never
    throw new Error('Unexpected GET ' + path)
  })
  const patchSpy = vi.mocked(dataApiService.patch).mockImplementation(async (path, options) => {
    if (path !== '/pa/event-subscriptions/sub-gh-1') throw new Error('Unexpected PATCH ' + path)
    const body = (options as { body: { notifyDuringQuietHours: boolean } }).body
    subscriptions = subscriptions.map((item) =>
      item.id === 'sub-gh-1' ? { ...item, notifyDuringQuietHours: body.notifyDuringQuietHours } : item
    )
    return subscriptions[0] as never
  })
  const ipcRequestSpy = vi.spyOn(ipcApi, 'request').mockImplementation(async (route, payload) => {
    if (route === 'ai.personal_assistant.event_subscriptions.unsubscribe') {
      const id = (payload as { subscriptionId: string }).subscriptionId
      subscriptions = subscriptions.filter((item) => item.id !== id)
      return undefined
    }
    return undefined
  })

  const { Wrapper } = createSWRTestWrapper()
  render(
    <I18nextProvider i18n={i18n}>
      <Wrapper>
        <AssistantSettingsDialog open onOpenChange={() => {}} agentId="pa-global" />
      </Wrapper>
    </I18nextProvider>
  )

  const dialog = await screen.findByRole('dialog', { name: en['personal_assistant.shared_settings.title'] })
  await user.click(await within(dialog).findByRole('tab', { name: en['library.config.dialogs.edit.page.channels'] }))

  const eventsSection = await within(dialog).findByRole('region', { name: en['personal_assistant.events.title'] })
  expect(await within(eventsSection).findByText('GitHub MCP')).toBeVisible()
  expect(within(eventsSection).getByText('pull_request.opened')).toBeVisible()
  expect(within(eventsSection).getByText(/3 notified · 1 saved for morning brief/)).toBeVisible()

  const quietHoursCheckbox = within(eventsSection).getByRole('checkbox', {
    name: en['personal_assistant.plan.notify_during_quiet_hours']
  })
  expect(quietHoursCheckbox).not.toBeChecked()
  await user.click(quietHoursCheckbox)
  await waitFor(() =>
    expect(patchSpy).toHaveBeenCalledWith('/pa/event-subscriptions/sub-gh-1', {
      body: { notifyDuringQuietHours: true }
    })
  )
  await waitFor(() => expect(quietHoursCheckbox).toBeChecked())

  await user.click(within(eventsSection).getByRole('button', { name: en['personal_assistant.events.unsubscribe'] }))
  await waitFor(() =>
    expect(ipcRequestSpy).toHaveBeenCalledWith('ai.personal_assistant.event_subscriptions.unsubscribe', {
      subscriptionId: 'sub-gh-1'
    })
  )
  expect(await within(eventsSection).findByText(en['personal_assistant.events.empty'])).toBeVisible()
  ipcRequestSpy.mockRestore()
})

it('renders 1-click mute during quiet hours on timeline entries with quietHoursOverrideSubscriptionId', async () => {
  const overrideEntry: AssistantEntry = {
    id: 'notice-override-1',
    kind: 'notice',
    text: 'Production alert from PagerDuty',
    createdAt: Date.parse('2026-12-28T03:10:00Z'),
    attachments: [],
    quietHoursOverrideSubscriptionId: 'sub-pd-1'
  }
  const { user } = await renderPage({ entries: [overrideEntry] })
  const patchSpy = vi.mocked(dataApiService.patch).mockResolvedValue({
    id: 'sub-pd-1',
    serverId: 'srv-pd',
    eventType: 'incident.triggered',
    enabled: true,
    notifyDuringQuietHours: false,
    receipt: { notifiedCount: 1, quietHoursCount: 0, suppressedCount: 0 },
    createdAt: 100
  })

  expect(await screen.findByText('Production alert from PagerDuty')).toBeVisible()
  const muteButton = screen.getByRole('button', { name: en['personal_assistant.events.mute_in_quiet_hours'] })
  expect(muteButton).toBeEnabled()

  await user.click(muteButton)
  await waitFor(() =>
    expect(patchSpy).toHaveBeenCalledWith('/pa/event-subscriptions/sub-pd-1', {
      body: { notifyDuringQuietHours: false }
    })
  )
  const mutedButton = await screen.findByRole('button', { name: en['personal_assistant.events.muted_in_quiet_hours'] })
  expect(mutedButton).toBeDisabled()
})

it('renders a clickable work continuation reference chip above sent user messages and opens work details on click', async () => {
  const work: WorkCardData = {
    workRef: 'work-checkout-2',
    revision: 2,
    title: 'Verify checkout-v2 shipping totals',
    owner: 'Cherry Assistant',
    status: 'completed',
    createdAt: Date.parse('2026-12-28T10:00:00Z'),
    artifacts: []
  }
  const sentContinueInput: AssistantEntry = {
    id: 'user-continue-1',
    kind: 'input',
    text: '1',
    createdAt: Date.parse('2026-12-28T10:05:00Z'),
    attachments: [],
    workRef: 'work-checkout-2',
    revision: 2
  }
  const { user } = await renderPage({ entries: [sentContinueInput], work: [work] })

  const log = await screen.findByRole('log')
  const messageRow = (await within(log).findByText('1')).closest<HTMLElement>('[data-message-id="user-continue-1"]')
  expect(messageRow).not.toBeNull()
  const refChip = messageRow!.querySelector<HTMLButtonElement>('[data-ui="personal-assistant.work-reference"]')
  expect(refChip).not.toBeNull()
  expect(refChip).toHaveTextContent('Verify checkout-v2 shipping totals')
  expect(refChip).toHaveTextContent(en['personal_assistant.work.revision'].replace('{{revision}}', '2'))

  await user.click(refChip!)
  const details = await screen.findByRole('complementary', { name: 'Verify checkout-v2 shipping totals' })
  expect(details).toBeVisible()
})
