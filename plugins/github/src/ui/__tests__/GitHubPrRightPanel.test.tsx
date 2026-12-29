// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type {
  ButtonHTMLAttributes,
  InputHTMLAttributes,
  MouseEvent,
  ReactElement,
  ReactNode,
  TextareaHTMLAttributes
} from 'react'
import { Activity, cloneElement, createContext, isValidElement, use } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { vcsTargetBranchChangedEvent } from '@cherrystudio/plugin-vcs/contract'

import { githubEvents } from '../../events'
import type { PullRequestDetail, WorkspaceGitHubStatus } from '../../server/rpcContract'
import { dispatchGitHubWorkspaceRefresh, setSelectedGitHubPr } from '../events'
import { clearAllGitHubUiCaches, syncGitHubIdentity } from '../githubDataCache'
import { GitHubPrRightPanel } from '../GitHubPrRightPanel'
import { useWorkspaceGitHubStatusQuery } from '../githubQueries'
import { clearMockPluginQueries, emitMockPluginEvent, useMockPluginEvent, useMockPluginQuery } from './mockPluginQuery'

const mockWorkspaceStatus = vi.fn()
const mockPrDetail = vi.fn()
const mockCheckLog = vi.fn()
const mockMerge = vi.fn()
const mockNotify = vi.fn()
const mockSubmitTurn = vi.fn()
const persistMockState = new Map<string, unknown>()

const mockRpcClient = {
  workspace: {
    status: (...args: unknown[]) => mockWorkspaceStatus(...args)
  },
  inbox: {
    detail: vi.fn()
  },
  pr: {
    artifacts: vi.fn(),
    artifactCredential: vi.fn(),
    detail: (...args: unknown[]) => mockPrDetail(...args),
    checkLog: (...args: unknown[]) => mockCheckLog(...args),
    review: vi.fn(),
    comment: vi.fn(),
    replyThread: vi.fn(),
    resolveThread: vi.fn(),
    merge: (...args: unknown[]) => mockMerge(...args)
  },
  action: {
    runStacked: vi.fn()
  }
}

vi.mock('@cherrystudio/plugin-sdk', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    PluginErrorCode: {
      ...(actual.PluginErrorCode as Record<string, string>),
      UNAVAILABLE: 'UNAVAILABLE'
    }
  }
})

vi.mock('@cherrystudio/plugin-sdk/ui', () => ({
  useAgent: () => ({ turns: { submit: (...args: unknown[]) => mockSubmitTurn(...args) } }),
  useWindow: () => ({ notify: mockNotify, openExternalUrl: vi.fn(async () => {}) }),
  usePersistCache: <T,>(key: string, initial: T) =>
    [persistMockState.has(key) ? (persistMockState.get(key) as T) : initial, vi.fn()] as const,
  usePluginEvent: (token: never, handler: never) => useMockPluginEvent(token, handler),
  usePluginQuery: (opts: never) => useMockPluginQuery(opts),
  usePluginRpcClient: () => mockRpcClient,
  usePluginTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}))

vi.mock('@cherrystudio/plugin-sdk/ui/agent', () => ({
  useAgentSessionActions: () => ({
    openRightPanel: vi.fn(),
    openDiffReview: vi.fn(),
    openFileInEditor: vi.fn()
  })
}))

vi.mock('@cherrystudio/ui', () => {
  const Button = ({
    children,
    type = 'button',
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & { size?: string; variant?: string }) => (
    <button type={type} {...props}>
      {children}
    </button>
  )
  const Badge = ({ children }: { children?: ReactNode; variant?: string; className?: string }) => (
    <span>{children}</span>
  )
  const Checkbox = ({ checked, onCheckedChange }: { checked?: boolean; onCheckedChange?: (next: boolean) => void }) => (
    <input
      type="checkbox"
      data-testid="mock-checkbox"
      checked={Boolean(checked)}
      onChange={(e) => onCheckedChange?.(e.target.checked)}
    />
  )
  const Dialog = ({ children, open }: { children?: ReactNode; open?: boolean }) =>
    open ? <div data-testid="mock-dialog">{children}</div> : null
  const DialogContent = ({ children }: { children?: ReactNode; size?: string }) => <div>{children}</div>
  const DialogDescription = ({ children }: { children?: ReactNode }) => <p>{children}</p>
  const DialogFooter = ({ children }: { children?: ReactNode; className?: string }) => <div>{children}</div>
  const DialogHeader = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const DialogTitle = ({ children }: { children?: ReactNode }) => <h2>{children}</h2>
  const DropdownMenu = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const DropdownMenuTrigger = ({ children, asChild }: { children: ReactNode; asChild?: boolean }) => {
    if (asChild && isValidElement(children)) {
      const child = children as ReactElement<{ onClick?: (e: MouseEvent) => void }>
      // eslint-disable-next-line @eslint-react/no-clone-element -- test stub reproduces Radix asChild slot
      return cloneElement(child, {})
    }
    return <button type="button">{children}</button>
  }
  const DropdownMenuContent = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const DropdownMenuItem = ({
    children,
    disabled,
    title,
    onSelect
  }: {
    children?: ReactNode
    disabled?: boolean
    title?: string
    onSelect?: () => void
  }) => (
    <button type="button" disabled={disabled} title={title} onClick={() => onSelect?.()}>
      {children}
    </button>
  )
  const Input = (props: InputHTMLAttributes<HTMLInputElement>) => <input {...props} />
  const Label = ({ children, htmlFor }: { children?: ReactNode; htmlFor?: string }) => (
    <label htmlFor={htmlFor}>{children}</label>
  )
  const Popover = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const PopoverTrigger = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const PopoverContent = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const Separator = () => <hr />
  const TabChangeContext = createContext<(value: string) => void>(() => {})
  const Tabs = ({ children, onValueChange }: { children?: ReactNode; onValueChange: (value: string) => void }) => (
    <TabChangeContext value={onValueChange}>{children}</TabChangeContext>
  )
  const TabsList = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const TabsTrigger = ({ children, value }: { children?: ReactNode; value: string }) => {
    const change = use(TabChangeContext)
    return (
      <button type="button" onClick={() => change(value)}>
        {children}
      </button>
    )
  }
  const TabsContent = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const Textarea = {
    Input: (props: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...props} />
  }

  return {
    Badge,
    Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
    Skeleton: () => <div />,
    Markdown: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    Button,
    Checkbox,
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
    Input,
    Label,
    Popover,
    PopoverContent,
    PopoverTrigger,
    Separator,
    Tabs,
    TabsContent,
    TabsList,
    TabsTrigger,
    Textarea
  }
})

function makeStatus(overrides?: Partial<WorkspaceGitHubStatus>): WorkspaceGitHubStatus {
  return {
    isGitRepo: true,
    isGitHubRepo: true,
    host: 'github.com',
    owner: 'CherryHQ',
    repo: 'cherry-studio',
    branch: 'feat/ui',
    defaultBranch: 'main',
    isDefaultBranch: false,
    hasUpstream: true,
    ahead: 0,
    behind: 0,
    dirtyCount: 0,
    workingTreeClean: true,
    hasConflicts: false,
    ghInstalled: true,
    ghAuthenticated: true,
    prDefaultDraft: false,
    prDefaultMergeMethod: 'squash',
    pr: {
      number: 50,
      title: 'Test PR',
      state: 'OPEN',
      isDraft: false,
      url: 'https://github.com/CherryHQ/cherry-studio/pull/50',
      headRefName: 'feat/ui',
      baseRefName: 'main',
      reviewDecision: null,
      checksTotal: 1,
      checksPassed: 0,
      checksFailed: 1,
      checksPending: 0
    },
    ...overrides
  }
}

function makeDetail(overrides?: Partial<PullRequestDetail>): PullRequestDetail {
  return {
    number: 50,
    title: 'Test PR',
    body: 'Body',
    state: 'OPEN',
    isDraft: false,
    url: 'https://github.com/CherryHQ/cherry-studio/pull/50',
    headRefName: 'feat/ui',
    baseRefName: 'main',
    author: 'alice',
    additions: 5,
    deletions: 1,
    changedFiles: 1,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    allowedMergeMethods: ['squash', 'rebase'],
    checks: [
      {
        id: '100:200:0',
        name: 'test',
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        normalizedState: 'FAILURE',
        detailsUrl: 'https://github.com/CherryHQ/cherry-studio/actions/runs/100/job/200',
        runId: '100',
        jobId: '200',
        workflowName: 'CI'
      }
    ],
    reviews: [],
    reviewThreads: [],
    comments: [],
    ...overrides
  }
}

describe('GitHubPrRightPanel', () => {
  beforeEach(() => {
    clearAllGitHubUiCaches()
    clearMockPluginQueries()
    mockRpcClient.pr.artifacts.mockReset()
    mockRpcClient.pr.artifactCredential.mockReset().mockResolvedValue('alice-credential')
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    )
    mockWorkspaceStatus.mockReset()
    mockPrDetail.mockReset()
    mockCheckLog.mockReset()
    mockMerge.mockReset()
    mockNotify.mockReset()
    mockSubmitTurn.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    cleanup()
    vi.restoreAllMocks()
    clearAllGitHubUiCaches()
    clearMockPluginQueries()
  })

  it('surfaces prError instead of No open PR and initializes inline draft default from settings', async () => {
    mockWorkspaceStatus.mockResolvedValueOnce(
      makeStatus({ pr: null, prError: 'API rate limit exceeded', prDefaultDraft: true })
    )
    render(<GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)

    await waitFor(() => expect(screen.getByText('panel.pr_error.title')).toBeTruthy())
    expect(screen.getByText('API rate limit exceeded')).toBeTruthy()
    expect(screen.queryByText('panel.no_pr.title')).toBeNull()

    mockWorkspaceStatus.mockResolvedValueOnce(makeStatus({ pr: null, prDefaultDraft: true }))
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))
    await waitFor(() => expect(screen.getByText('panel.no_pr.title')).toBeTruthy())
    const draftCheckbox = screen.getByTestId<HTMLInputElement>('mock-checkbox')
    expect(draftCheckbox.checked).toBe(true)
  })

  describe('PR artifacts', () => {
    const target = {
      host: 'github.com',
      owner: 'CherryHQ',
      repo: 'cherry-studio',
      number: 50,
      headRefOid: 'a'.repeat(40)
    }
    const old = {
      number: 1,
      name: 'verification',
      type: 'generic',
      body: 'Old report',
      author: null,
      commitOid: 'b'.repeat(40)
    }
    const current = { ...old, number: 2, name: 'current', body: 'Current report', commitOid: target.headRefOid }
    const artifacts = mockRpcClient.pr.artifacts

    async function openArtifacts(detail: Partial<PullRequestDetail> = {}) {
      mockWorkspaceStatus.mockResolvedValue(makeStatus())
      mockPrDetail.mockResolvedValue(makeDetail({ ...target, viewerLogin: 'alice', ...detail }))
      render(
        <GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />
      )
      fireEvent.click(await screen.findByText('pr.tabs.artifacts'))
    }

    it('waits for the new viewer before requesting reports after an account switch', async () => {
      const auth = { installed: true, authenticated: true, host: target.host, username: 'alice' }
      syncGitHubIdentity(auth)
      artifacts.mockResolvedValueOnce({ reports: [old] }).mockResolvedValue({ reports: [] })
      await openArtifacts()
      await screen.findByText(old.body)
      const next = Promise.withResolvers<PullRequestDetail>()
      mockPrDetail.mockReturnValueOnce(next.promise)
      await act(async () => {
        syncGitHubIdentity({ ...auth, username: 'bob' })
      })
      expect(screen.queryByText(old.body)).toBeNull()
      expect(artifacts).toHaveBeenCalledTimes(1)
      await act(async () => next.resolve(makeDetail({ ...target, viewerLogin: 'bob' })))
      await screen.findByText('pr.artifacts.empty')
      expect(artifacts).toHaveBeenCalledTimes(2)
    })

    it('cancels an unshared request on exit', async () => {
      artifacts.mockReturnValue(new Promise(() => {}))
      await openArtifacts({ headRefOid: undefined })
      await waitFor(() => expect(artifacts).toHaveBeenCalledTimes(1))
      fireEvent.click(screen.getByText('pr.tabs.overview'))
      expect(artifacts.mock.calls[0][1]?.signal.aborted).toBe(true)
    })

    it('reloads reports after a cache clear while the panel is hidden', async () => {
      mockWorkspaceStatus.mockResolvedValue(makeStatus())
      mockPrDetail.mockResolvedValue(makeDetail(target))
      const next = Promise.withResolvers<{ reports: (typeof current)[] }>()
      artifacts.mockResolvedValueOnce({ reports: [old] }).mockReturnValueOnce(next.promise)
      const panel = (mode: 'visible' | 'hidden') => (
        <Activity mode={mode}>
          <GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />
        </Activity>
      )
      const { rerender } = render(panel('visible'))
      fireEvent.click(await screen.findByText('pr.tabs.artifacts'))
      await screen.findByText(old.body)
      rerender(panel('hidden'))
      act(() => clearAllGitHubUiCaches())
      rerender(panel('visible'))
      await waitFor(() => expect(artifacts).toHaveBeenCalledTimes(2))
      expect(screen.queryByText(old.body)).toBeNull()
      await act(async () => next.resolve({ reports: [current] }))
      await screen.findByText(current.body)
    })

    it('keeps partial results readable without replacing the complete cache', async () => {
      artifacts
        .mockResolvedValueOnce({ reports: [old], failedQuery: 'revision' })
        .mockResolvedValueOnce({ reports: [current, old] })
        .mockResolvedValueOnce({
          reports: [
            { ...current, body: 'Updated' },
            { ...old, commitOid: null, body: 'Obsolete fallback' }
          ],
          failedQuery: 'all'
        })
        .mockRejectedValueOnce(new Error('Offline'))
      await openArtifacts()
      await screen.findByText(old.body)
      expect(screen.queryByText('pr.artifacts.no_current')).toBeNull()
      expect(screen.getByText('pr.artifacts.partial')).toBeTruthy()
      fireEvent.click(screen.getByText('common.retry'))
      await screen.findByText(current.body)
      expect(screen.getByRole('button', { name: /verification/, expanded: false })).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'pr.artifacts.refresh' }))
      await screen.findByText('Updated')
      fireEvent.click(screen.getByRole('button', { name: /verification/, expanded: false }))
      expect(screen.getByText(old.body)).toBeTruthy()
      fireEvent.click(screen.getByText('pr.tabs.overview'))
      fireEvent.click(screen.getByText('pr.tabs.artifacts'))
      await screen.findByText('pr.artifacts.error')
      expect(screen.getByText(current.body)).toBeTruthy()
      expect(screen.getByText(old.name)).toBeTruthy()
    })

    it('reuses reports within the TTL and keeps the report and SHA if refresh fails', async () => {
      artifacts.mockResolvedValueOnce({ reports: [old] }).mockRejectedValueOnce(new Error('Offline'))
      await openArtifacts()
      await screen.findByText(old.body)
      fireEvent.click(screen.getByText('pr.tabs.overview'))
      fireEvent.click(screen.getByText('pr.tabs.artifacts'))
      await screen.findByText(old.body)
      expect(artifacts).toHaveBeenCalledTimes(1)
      fireEvent.click(screen.getByText('pr.tabs.overview'))
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 121_000)
      fireEvent.click(screen.getByText('pr.tabs.artifacts'))
      await screen.findByText('pr.artifacts.error')
      expect(screen.getByText(old.body)).toBeTruthy()
      expect(screen.getByTitle(target.headRefOid)).toBeTruthy()
      artifacts.mockResolvedValueOnce({ reports: [current] })
      fireEvent.click(screen.getByText('common.retry'))
      await screen.findByText(current.body)

      // An external switch leaves the PR detail and its viewerLogin untouched.
      fireEvent.click(screen.getByText('pr.tabs.overview'))
      mockRpcClient.pr.artifactCredential.mockResolvedValue('bob-credential')
      artifacts.mockRejectedValueOnce(new Error('Repository access denied'))
      fireEvent.click(screen.getByText('pr.tabs.artifacts'))
      expect(screen.queryByText(current.body)).toBeNull()
      await screen.findByText('pr.artifacts.error')
      expect(screen.queryByText(current.body)).toBeNull()
      expect(artifacts.mock.lastCall?.[0]).toMatchObject({ credential: 'bob-credential' })
    })

    it('keeps source open for the same SHA and labels older reports after a push', async () => {
      artifacts.mockResolvedValue({ reports: [current] })
      await openArtifacts()
      fireEvent.click(await screen.findByText('pr.artifacts.source'))
      expect(artifacts.mock.calls[0][0]).toEqual({ ...target, credential: 'alice-credential' })
      mockPrDetail.mockResolvedValue(makeDetail({ ...target, viewerLogin: 'alice', title: 'Updated title' }))
      await act(async () => dispatchGitHubWorkspaceRefresh('/ws'))
      expect(screen.getByText('Updated title')).toBeTruthy()
      expect(screen.getByText('pr.artifacts.preview')).toBeTruthy()
      expect(artifacts).toHaveBeenCalledTimes(1)

      const next = { ...target, headRefOid: 'b'.repeat(40) }
      mockPrDetail.mockResolvedValue(makeDetail({ ...next, viewerLogin: 'alice' }))
      act(() => dispatchGitHubWorkspaceRefresh('/ws'))
      const status = await screen.findByText('pr.artifacts.no_current')
      expect(within(status).getByTitle(next.headRefOid).textContent).toBe('bbbbbbb')
      expect(artifacts.mock.lastCall?.[0]).toEqual({ ...next, credential: 'alice-credential' })
      const previous = screen.getByRole('button', { name: /current.*pr.artifacts.other_commit.*aaaaaaa/ })
      fireEvent.click(previous)
      expect(screen.queryByText(current.body)).toBeNull()
      fireEvent.click(previous)
      expect(screen.getByText(current.body)).toBeTruthy()

      mockPrDetail.mockResolvedValue(makeDetail({ ...target, host: 'github.example.org' }))
      act(() => dispatchGitHubWorkspaceRefresh('/ws'))
      await waitFor(() => expect(screen.queryByText('pr.tabs.artifacts')).toBeNull())
    })
  })

  it('orders default merge method first, disables unsupported methods, reports queued merge, sends expectedRepo, and reloads once per merge', async () => {
    mockWorkspaceStatus.mockResolvedValue(makeStatus({ prDefaultMergeMethod: 'rebase' }))
    mockPrDetail.mockResolvedValue(makeDetail({ allowedMergeMethods: ['squash', 'rebase'] }))
    mockMerge.mockResolvedValueOnce({ ok: true, status: 'queued' })

    render(<GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByText('#50')).toBeTruthy())

    const mergeButtonDisabled = screen.getByRole<HTMLButtonElement>('button', { name: 'pr.merge.merge' })
    expect(mergeButtonDisabled.disabled).toBe(true)

    const rebaseButton = screen.getByRole<HTMLButtonElement>('button', { name: /pr\.merge\.rebase/ })
    expect(rebaseButton.disabled).toBe(false)
    expect(rebaseButton.textContent).toContain('pr.merge.default_badge')

    fireEvent.click(rebaseButton)
    fireEvent.click(screen.getAllByRole('button', { name: 'pr.merge.button' }).at(-1)!)

    await waitFor(() =>
      expect(mockMerge).toHaveBeenCalledWith({
        workspacePath: '/ws',
        number: 50,
        method: 'rebase',
        deleteBranch: true,
        expectedRepo: { host: 'github.com', owner: 'CherryHQ', repo: 'cherry-studio' }
      })
    )
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'info',
        title: expect.stringContaining('toast.pr_merge_queued')
      })
    )
    // Initial load + 1 refresh triggered via dispatchGitHubWorkspaceRefresh (no duplicate direct loadData call)
    expect(mockWorkspaceStatus).toHaveBeenCalledTimes(2)
  })

  it('lets an admin choose an allowed merge method for a blocked force merge after confirmation', async () => {
    mockWorkspaceStatus.mockResolvedValue(makeStatus({ prDefaultMergeMethod: 'squash' }))
    mockPrDetail.mockResolvedValue(
      makeDetail({ mergeStateStatus: 'BLOCKED', viewerIsAdmin: true, allowedMergeMethods: ['squash', 'rebase'] })
    )
    mockMerge.mockResolvedValueOnce({ ok: true, status: 'merged' })

    render(<GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByText('#50')).toBeTruthy())

    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'pr.merge.button' }).disabled).toBe(false)
    const rebaseItem = screen.getByRole<HTMLButtonElement>('button', { name: /pr\.merge\.rebase/ })
    expect(rebaseItem.disabled).toBe(false)

    fireEvent.click(rebaseItem)
    expect(screen.getByTestId('mock-dialog')).toBeTruthy()
    expect(screen.getByText(/pr\.merge\.force_confirm_description/)).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: 'pr.merge.force_button' }).at(-1)!)

    await waitFor(() =>
      expect(mockMerge).toHaveBeenCalledWith({
        workspacePath: '/ws',
        number: 50,
        method: 'rebase',
        deleteBranch: true,
        expectedRepo: { host: 'github.com', owner: 'CherryHQ', repo: 'cherry-studio' },
        bypassBranchProtection: true
      })
    )
  })

  it('disables merge methods the repository does not allow during admin force merge', async () => {
    mockWorkspaceStatus.mockResolvedValue(makeStatus({ prDefaultMergeMethod: 'squash' }))
    mockPrDetail.mockResolvedValue(
      makeDetail({ mergeStateStatus: 'BLOCKED', viewerIsAdmin: true, allowedMergeMethods: ['merge'] })
    )

    render(<GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByText('#50')).toBeTruthy())

    expect(screen.getByRole<HTMLButtonElement>('button', { name: /pr\.merge\.squash/ }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /pr\.merge\.rebase/ }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /pr\.merge\.merge/ }).disabled).toBe(false)
  })

  it('keeps a blocked merge disabled for non-admins', async () => {
    mockWorkspaceStatus.mockResolvedValue(makeStatus({ prDefaultMergeMethod: 'squash' }))
    mockPrDetail.mockResolvedValue(
      makeDetail({ mergeStateStatus: 'BLOCKED', viewerIsAdmin: false, allowedMergeMethods: ['squash', 'rebase'] })
    )

    render(<GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByText('#50')).toBeTruthy())

    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'pr.merge.button' }).disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'pr.merge.force_button' })).toBeNull()
  })

  it('keeps a newer comment when the previous post succeeds', async () => {
    mockWorkspaceStatus.mockResolvedValue(makeStatus())
    mockPrDetail.mockResolvedValue(makeDetail())
    const pending = Promise.withResolvers<{ ok: boolean }>()
    mockRpcClient.pr.comment.mockReturnValueOnce(pending.promise)
    render(<GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)

    const box = await screen.findByPlaceholderText('pr.overview.add_comment_placeholder')
    fireEvent.change(box, { target: { value: 'First comment' } })
    fireEvent.click(screen.getByRole('button', { name: 'pr.overview.post_comment' }))
    expect(mockRpcClient.pr.comment).toHaveBeenCalledWith(expect.objectContaining({ body: 'First comment' }))
    fireEvent.change(box, { target: { value: 'Follow-up' } })
    await act(async () => pending.resolve({ ok: true }))
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder').value).toBe(
      'Follow-up'
    )
  })

  it('does not offer admin bypass for a blocked draft PR', async () => {
    mockWorkspaceStatus.mockResolvedValue(makeStatus({ prDefaultMergeMethod: 'squash' }))
    mockPrDetail.mockResolvedValue(
      makeDetail({ isDraft: true, mergeStateStatus: 'BLOCKED', viewerIsAdmin: true, allowedMergeMethods: ['squash'] })
    )

    render(<GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByText('#50')).toBeTruthy())

    expect(screen.queryByRole('button', { name: 'pr.merge.force_button' })).toBeNull()
  })

  it('reports cleanupWarning when PR merge succeeds with local branch cleanup failure', async () => {
    mockWorkspaceStatus.mockResolvedValue(makeStatus({ prDefaultMergeMethod: 'squash' }))
    mockPrDetail.mockResolvedValue(makeDetail({ allowedMergeMethods: ['squash', 'rebase'] }))
    mockMerge.mockResolvedValueOnce({ ok: true, status: 'merged', cleanupWarning: 'unmerged local branch' })

    render(<GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByText('#50')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: /pr\.merge\.squash/ }))
    fireEvent.click(screen.getAllByRole('button', { name: 'pr.merge.button' }).at(-1)!)

    await waitFor(() =>
      expect(mockNotify).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'warn',
          title: expect.stringContaining('toast.pr_merged_cleanup_warning'),
          description: 'unmerged local branch'
        })
      )
    )
  })

  it('clears stale PR detail and pending confirmations when repo identity changes or status refresh fails', async () => {
    mockWorkspaceStatus.mockResolvedValueOnce(makeStatus())
    mockPrDetail.mockResolvedValueOnce(makeDetail({ number: 50 }))

    render(<GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByText('#50')).toBeTruthy())

    // Open merge confirmation dialog for CherryHQ/cherry-studio PR #50
    fireEvent.click(screen.getByRole('button', { name: /pr\.merge\.squash/ }))
    expect(screen.getByTestId('mock-dialog')).toBeTruthy()

    // Status refresh switches workspace to another repo whose PR detail load fails
    mockWorkspaceStatus.mockResolvedValueOnce(
      makeStatus({
        owner: 'OtherOrg',
        repo: 'other-repo',
        pr: {
          number: 77,
          title: 'Other PR',
          state: 'OPEN',
          isDraft: false,
          url: 'https://github.com/OtherOrg/other-repo/pull/77',
          headRefName: 'feat/ui',
          baseRefName: 'main',
          reviewDecision: null,
          checksTotal: 0,
          checksPassed: 0,
          checksFailed: 0,
          checksPending: 0
        }
      })
    )
    mockPrDetail.mockRejectedValueOnce(new Error('Other repo detail unavailable'))
    await act(async () => {
      dispatchGitHubWorkspaceRefresh('/ws')
    })

    await waitFor(() => expect(screen.getByText('Other repo detail unavailable')).toBeTruthy())
    expect(screen.queryByText('#50')).toBeNull()
    expect(screen.queryByTestId('mock-dialog')).toBeNull()

    // Recover onto PR #77, then fail workspace.status refresh completely: stale #77 detail must not remain actionable
    mockWorkspaceStatus.mockResolvedValueOnce(
      makeStatus({
        owner: 'OtherOrg',
        repo: 'other-repo',
        pr: {
          number: 77,
          title: 'Other PR',
          state: 'OPEN',
          isDraft: false,
          url: 'https://github.com/OtherOrg/other-repo/pull/77',
          headRefName: 'feat/ui',
          baseRefName: 'main',
          reviewDecision: null,
          checksTotal: 0,
          checksPassed: 0,
          checksFailed: 0,
          checksPending: 0
        }
      })
    )
    mockPrDetail.mockResolvedValueOnce(
      makeDetail({
        host: 'github.com',
        owner: 'OtherOrg',
        repo: 'other-repo',
        number: 77,
        title: 'Other PR'
      })
    )
    await act(async () => {
      dispatchGitHubWorkspaceRefresh('/ws')
    })
    await waitFor(() => expect(screen.getByText('#77')).toBeTruthy())

    // Switching to another PR (#78) in the same repo must also clear open confirmation dialogs for #77
    fireEvent.click(screen.getByRole('button', { name: /pr\.merge\.squash/ }))
    expect(screen.getByTestId('mock-dialog')).toBeTruthy()
    mockWorkspaceStatus.mockResolvedValueOnce(
      makeStatus({
        owner: 'OtherOrg',
        repo: 'other-repo',
        pr: {
          number: 78,
          title: 'Next PR',
          state: 'OPEN',
          isDraft: false,
          url: 'https://github.com/OtherOrg/other-repo/pull/78',
          headRefName: 'feat/ui-2',
          baseRefName: 'main',
          reviewDecision: null,
          checksTotal: 0,
          checksPassed: 0,
          checksFailed: 0,
          checksPending: 0
        }
      })
    )
    mockPrDetail.mockResolvedValueOnce(
      makeDetail({
        host: 'github.com',
        owner: 'OtherOrg',
        repo: 'other-repo',
        number: 78,
        title: 'Next PR'
      })
    )
    await act(async () => {
      dispatchGitHubWorkspaceRefresh('/ws')
    })
    await waitFor(() => expect(screen.getByText('#78')).toBeTruthy())
    expect(screen.queryByTestId('mock-dialog')).toBeNull()

    mockWorkspaceStatus.mockRejectedValueOnce(new Error('GitHub status network error'))
    await act(async () => {
      dispatchGitHubWorkspaceRefresh('/ws')
    })
    await waitFor(() => expect(screen.getByText('GitHub status network error')).toBeTruthy())
    expect(screen.queryByText('#78')).toBeNull()
  })

  it('passes run-wide fallback logScope to autofix, warns when Agent rejects prompt, and renders review thread errors/truncation', async () => {
    mockWorkspaceStatus.mockResolvedValue(makeStatus())
    mockPrDetail.mockResolvedValue(
      makeDetail({
        reviewThreadsTruncated: true,
        reviewThreads: [
          {
            id: 'PRRT_1',
            path: 'src/app.ts',
            line: 12,
            startLine: null,
            isResolved: false,
            isOutdated: false,
            commentsTruncated: true,
            comments: [{ id: 'C1', author: 'bob', body: 'Check null', createdAt: '' }]
          }
        ]
      })
    )
    mockCheckLog.mockResolvedValue({ log: 'failing log', truncated: false, scope: 'run' })
    mockSubmitTurn.mockResolvedValue(false)

    render(<GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByText('pr.reviews.truncated')).toBeTruthy())
    expect(screen.getByText('pr.reviews.comments_truncated')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'pr.checks.autofix' }))
    await waitFor(() => expect(mockSubmitTurn).toHaveBeenCalled())
    expect(mockSubmitTurn).toHaveBeenCalledWith('s1', expect.stringContaining('Run-wide failed log excerpt'))
    expect(mockNotify).toHaveBeenCalledWith({ level: 'warn', title: 'toast.agent_prompt_rejected' })

    mockSubmitTurn.mockRejectedValueOnce(new Error('submit unavailable'))
    fireEvent.click(screen.getByRole('button', { name: 'pr.checks.autofix' }))
    await waitFor(() =>
      expect(mockNotify).toHaveBeenCalledWith({
        level: 'error',
        title: 'toast.action_failed',
        description: 'submit unavailable'
      })
    )

    // Review thread load error surface
    mockPrDetail.mockResolvedValueOnce(makeDetail({ reviewThreadsError: 'GraphQL timeout', reviewThreads: [] }))
    fireEvent.click(screen.getByRole('button', { name: 'common.refresh' }))
    await waitFor(() => expect(screen.getByText('pr.reviews.load_error')).toBeTruthy())
    expect(screen.getByText('GraphQL timeout')).toBeTruthy()
  })

  it('aborts delayed Autofix submission if the panel becomes inactive while checkLog is in flight', async () => {
    let resolveLog!: (value: { log: string; truncated: boolean; scope: 'run' }) => void
    mockWorkspaceStatus.mockResolvedValue(makeStatus())
    mockPrDetail.mockResolvedValue(makeDetail())
    mockCheckLog.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLog = resolve
        })
    )

    const { rerender } = render(
      <GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />
    )
    await waitFor(() => expect(screen.getByRole('button', { name: 'pr.checks.autofix' })).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: 'pr.checks.autofix' }))
    await waitFor(() => expect(mockCheckLog).toHaveBeenCalledTimes(1))

    rerender(
      <GitHubPrRightPanel
        active={false}
        panelId="github-pr"
        scope={{ sessionId: 's1', workspacePath: '/ws' } as never}
      />
    )
    await act(async () => {
      resolveLog({ log: 'late failure log', truncated: false, scope: 'run' })
    })

    expect(mockSubmitTurn).not.toHaveBeenCalled()
    expect(mockNotify).not.toHaveBeenCalled()
  })

  it('forwards AbortSignal and force on workspace PR detail queries and manual refresh', async () => {
    mockWorkspaceStatus.mockResolvedValue(makeStatus())
    mockPrDetail.mockResolvedValue(makeDetail())

    render(<GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByText('#50')).toBeTruthy())

    expect(mockPrDetail).toHaveBeenCalledWith(
      expect.objectContaining({ workspacePath: '/ws', number: 50, force: false }),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )

    fireEvent.click(screen.getByRole('button', { name: 'common.refresh' }))
    await waitFor(() =>
      expect(mockPrDetail).toHaveBeenCalledWith(
        expect.objectContaining({ workspacePath: '/ws', number: 50, force: true }),
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      )
    )
  })

  it('forces a single workspace status refresh when vcsTargetBranchChangedEvent fires and retains the updated target branch', async () => {
    let cachedBranch = 'main'
    mockWorkspaceStatus.mockImplementation(async (input: { force?: boolean }) => {
      if (input.force) cachedBranch = 'release'
      return makeStatus({ pr: null, targetBranch: cachedBranch })
    })

    function TargetBranchProbe() {
      const q = useWorkspaceGitHubStatusQuery('/ws', 's1')
      return <output data-testid="resolved-target-branch">{q.data?.targetBranch ?? ''}</output>
    }

    render(
      <>
        <TargetBranchProbe />
        <GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />
      </>
    )
    await waitFor(() => expect(screen.getByTestId('resolved-target-branch').textContent).toBe('main'))
    mockWorkspaceStatus.mockClear()

    // Simulate stale 30s server cache returning 'main' for any non-forced read.
    cachedBranch = 'main'
    mockWorkspaceStatus.mockImplementation(async (input: { force?: boolean }) =>
      makeStatus({ pr: null, targetBranch: input.force ? 'release' : 'main' })
    )

    act(() => {
      emitMockPluginEvent(vcsTargetBranchChangedEvent, {
        workspacePath: '/ws',
        sessionId: 's1',
        target: 'release'
      })
    })

    await waitFor(() => expect(screen.getByTestId('resolved-target-branch').textContent).toBe('release'))
    // Flush microtasks to prove no trailing ordinary revalidation overwrites 'release' with 'main'.
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByTestId('resolved-target-branch').textContent).toBe('release')
    expect(mockWorkspaceStatus).toHaveBeenCalledTimes(1)
    expect(mockWorkspaceStatus).toHaveBeenCalledWith(
      expect.objectContaining({ workspacePath: '/ws', sessionId: 's1', force: true }),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
  })

  it('closes pending merge confirmation on warm mount when workspace resolves a different PR and isolates detail keys by repo', async () => {
    const statusPrA = makeStatus({
      owner: 'OrgA',
      repo: 'repo-a',
      pr: {
        number: 50,
        title: 'PR A',
        state: 'OPEN',
        isDraft: false,
        url: 'https://github.com/OrgA/repo-a/pull/50',
        headRefName: 'feat/pr-a',
        baseRefName: 'main',
        reviewDecision: null,
        checksTotal: 1,
        checksPassed: 1,
        checksFailed: 0,
        checksPending: 0
      }
    })
    const detailPrA = makeDetail({ owner: 'OrgA', repo: 'repo-a', number: 50, title: 'PR A' })
    mockWorkspaceStatus.mockResolvedValue(statusPrA)
    mockPrDetail.mockResolvedValue(detailPrA)

    // Pre-populate shared workspace query before GitHubPrRightPanel mounts (warm mount).
    function WarmHeaderProbe() {
      const q = useWorkspaceGitHubStatusQuery('/ws', 's1')
      return <output data-testid="warm-merge-ready">{q.data ? 'ready' : 'loading'}</output>
    }

    const view = render(<WarmHeaderProbe />)
    await waitFor(() => expect(screen.getByTestId('warm-merge-ready').textContent).toBe('ready'))

    view.rerender(
      <>
        <WarmHeaderProbe />
        <GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />
      </>
    )
    await waitFor(() => expect(screen.getByText('PR A')).toBeTruthy())

    // Open merge confirmation dialog for PR A.
    fireEvent.click(screen.getByRole('button', { name: /pr\.merge\.squash/ }))
    expect(screen.getByTestId('mock-dialog')).toBeTruthy()

    // Workspace refresh resolves same PR #50 on a DIFFERENT repository remote (OrgB/repo-b) while refresh is pending.
    const pendingDetailB = Promise.withResolvers<PullRequestDetail>()
    mockWorkspaceStatus.mockResolvedValue(
      makeStatus({
        owner: 'OrgB',
        repo: 'repo-b',
        pr: {
          number: 50,
          title: 'PR B on another remote',
          state: 'OPEN',
          isDraft: false,
          url: 'https://github.com/OrgB/repo-b/pull/50',
          headRefName: 'feat/pr-b',
          baseRefName: 'main',
          reviewDecision: null,
          checksTotal: 1,
          checksPassed: 1,
          checksFailed: 0,
          checksPending: 0
        }
      })
    )
    mockPrDetail.mockReturnValueOnce(pendingDetailB.promise)

    await act(async () => {
      dispatchGitHubWorkspaceRefresh('/ws')
    })

    // While PR B detail is still loading, PR A's writable detail AND merge confirmation MUST NOT remain open.
    await waitFor(() => expect(screen.queryByTestId('mock-dialog')).toBeNull())
    expect(screen.queryByText('PR A')).toBeNull()

    await act(async () => {
      pendingDetailB.resolve(makeDetail({ owner: 'OrgB', repo: 'repo-b', number: 50, title: 'PR B on another remote' }))
    })
    await waitFor(() => expect(screen.getByText('PR B on another remote')).toBeTruthy())
    expect(screen.queryByTestId('mock-dialog')).toBeNull()
  })

  it('preserves force on inactive vcsTargetBranchChangedEvent and scopes github.auth.changed draft clears by host', async () => {
    let targetBranch = 'main'
    // Return stale 'main' when force is false and fresh targetBranch ONLY when force is true.
    mockWorkspaceStatus.mockImplementation(async (input: { readonly force?: boolean }) =>
      makeStatus({ targetBranch: input.force ? targetBranch : 'main' })
    )
    mockPrDetail.mockResolvedValue(makeDetail({ viewerLogin: 'alice', title: 'Alice PR' }))

    function PanelWithProbe({ show }: { readonly show: boolean }) {
      const statusQuery = useWorkspaceGitHubStatusQuery('/ws', 's1', { enabled: show })
      return show ? (
        <>
          <output data-testid="reopened-target-branch">{statusQuery.data?.targetBranch ?? 'loading'}</output>
          <GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />
        </>
      ) : (
        <div />
      )
    }

    const view = render(<PanelWithProbe show />)
    await waitFor(() => expect(screen.getByText('Alice PR')).toBeTruthy())

    // Type a comment draft and open merge confirmation on github.com.
    const commentBox = screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder')
    fireEvent.change(commentBox, { target: { value: 'Draft on github.com' } })
    fireEvent.click(screen.getByRole('button', { name: /pr\.merge\.squash/ }))
    expect(screen.getByTestId('mock-dialog')).toBeTruthy()

    // Another GitHub Enterprise host changing auth MUST NOT wipe github.com drafts or confirmations.
    act(() => {
      emitMockPluginEvent(githubEvents.tokens['github.auth.changed'], {
        host: 'ghe.corp.com',
        authenticated: true,
        username: 'enterprise-user'
      })
    })
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder').value).toBe(
      'Draft on github.com'
    )
    expect(screen.getByTestId('mock-dialog')).toBeTruthy()

    // Same host (github.com) changing auth MUST clear drafts and close merge confirmation.
    act(() => {
      emitMockPluginEvent(githubEvents.tokens['github.auth.changed'], {
        host: 'github.com',
        authenticated: true,
        username: 'bob'
      })
    })
    await waitFor(() => expect(screen.queryByTestId('mock-dialog')).toBeNull())
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder').value).toBe('')

    // Unmount panel, fire vcsTargetBranchChangedEvent while inactive -> reopening within 30s MUST force-fetch 'release'.
    view.rerender(<PanelWithProbe show={false} />)
    mockWorkspaceStatus.mockClear()
    targetBranch = 'release'
    act(() => {
      emitMockPluginEvent(vcsTargetBranchChangedEvent, {
        workspacePath: '/ws',
        sessionId: 's1',
        target: 'release'
      })
    })

    view.rerender(<PanelWithProbe show />)
    await waitFor(() => expect(screen.getByTestId('reopened-target-branch').textContent).toBe('release'))
    expect(mockWorkspaceStatus).toHaveBeenCalledWith(
      expect.objectContaining({ workspacePath: '/ws', sessionId: 's1', force: true }),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
  })

  it('refreshes the same remote PR across separate worktrees while ignoring unrelated repo inbox events', async () => {
    let prBodyVersion = 1
    mockWorkspaceStatus.mockImplementation(async (input: { readonly workspacePath: string }) =>
      makeStatus({
        owner: 'CherryHQ',
        repo: 'cherry-studio',
        pr: {
          number: 50,
          title: `Shared PR (${input.workspacePath})`,
          state: 'OPEN',
          isDraft: false,
          url: 'https://github.com/CherryHQ/cherry-studio/pull/50',
          headRefName: 'feat/shared',
          baseRefName: 'main',
          reviewDecision: null,
          checksTotal: 1,
          checksPassed: 1,
          checksFailed: 0,
          checksPending: 0
        }
      })
    )
    mockPrDetail.mockImplementation(async () =>
      makeDetail({
        owner: 'CherryHQ',
        repo: 'cherry-studio',
        number: 50,
        title: 'Shared PR',
        body: `Body v${prBodyVersion}`
      })
    )

    render(
      <GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's-b', workspacePath: '/ws-b' } as never} />
    )
    await waitFor(() => expect(screen.getByText('Body v1')).toBeTruthy())
    mockWorkspaceStatus.mockClear()
    mockPrDetail.mockClear()

    // Unrelated repo inbox event (no workspacePath) MUST NOT refresh /ws-b (CherryHQ/cherry-studio).
    prBodyVersion = 2
    act(() => {
      emitMockPluginEvent(githubEvents.tokens['github.pr.updated'], {
        owner: 'OtherOrg',
        repo: 'other-repo',
        number: 99
      })
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(mockWorkspaceStatus).not.toHaveBeenCalled()
    expect(mockPrDetail).not.toHaveBeenCalled()

    // Comment from ANOTHER worktree (/ws-a) on the SAME remote PR (CherryHQ/cherry-studio#50) MUST refresh /ws-b.
    act(() => {
      emitMockPluginEvent(githubEvents.tokens['github.pr.updated'], {
        workspacePath: '/ws-a',
        owner: 'CherryHQ',
        repo: 'cherry-studio',
        number: 50
      })
    })
    await waitFor(() => expect(screen.getByText('Body v2')).toBeTruthy())
    expect(mockWorkspaceStatus).toHaveBeenCalledTimes(1)
    expect(mockPrDetail).toHaveBeenCalledWith(
      expect.objectContaining({ workspacePath: '/ws-b', number: 50 }),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
  })

  it('derives auth draft host from the displayed workspace PR even when a bound enterprise PR exists, and ignores inbox events on non-GitHub workspaces', async () => {
    // 1. Non-GitHub workspace ignores repository-qualified inbox events without workspacePath.
    mockWorkspaceStatus.mockResolvedValueOnce(
      makeStatus({ isGitHubRepo: false, host: undefined, owner: undefined, repo: undefined, pr: null })
    )
    function NonGitHubProbe() {
      const q = useWorkspaceGitHubStatusQuery('/local-non-gh', 's-local')
      return <output data-testid="non-gh-status">{q.data ? String(q.data.isGitHubRepo) : 'loading'}</output>
    }
    const localView = render(<NonGitHubProbe />)
    await waitFor(() => expect(screen.getByTestId('non-gh-status').textContent).toBe('false'))
    mockWorkspaceStatus.mockClear()

    act(() => {
      emitMockPluginEvent(githubEvents.tokens['github.pr.updated'], {
        owner: 'CherryHQ',
        repo: 'cherry-studio',
        number: 123
      })
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(mockWorkspaceStatus).not.toHaveBeenCalled()
    localView.unmount()

    // 2. Session bound to an enterprise PR (production NUL-delimited identity key format) on a github.com
    //    workspace displaying its own branch PR:
    //    - ghe.corp.com auth change MUST NOT clear the displayed github.com draft;
    //    - writing a draft on the enterprise PR, switching back to github.com branch PR, and receiving
    //      github.com auth change MUST preserve the unsent enterprise draft when returning to it.
    persistMockState.set('pr_agent_sessions', {
      'ghe.corp.com::ent-alice\0corp/app#7': ['s-mixed']
    })
    try {
      mockWorkspaceStatus.mockResolvedValue(
        makeStatus({ host: 'github.com', owner: 'CherryHQ', repo: 'cherry-studio' })
      )
      mockPrDetail.mockResolvedValue(makeDetail({ host: 'github.com', title: 'Workspace Branch PR' }))
      mockRpcClient.inbox.detail.mockResolvedValue({
        ...makeDetail({
          host: 'ghe.corp.com',
          owner: 'corp',
          repo: 'app',
          number: 7,
          title: 'Enterprise Bound PR',
          viewerLogin: 'ent-alice'
        }),
        isCrossRepository: false
      })

      render(
        <GitHubPrRightPanel
          active
          panelId="github-pr"
          scope={{ sessionId: 's-mixed', workspacePath: '/ws-mixed' } as never}
        />
      )
      await waitFor(() => expect(screen.getByText('Workspace Branch PR')).toBeTruthy())

      // Draft on displayed github.com PR survives ghe.corp.com auth change.
      fireEvent.change(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder'), {
        target: { value: 'Draft on displayed github.com PR' }
      })
      act(() => {
        emitMockPluginEvent(githubEvents.tokens['github.auth.changed'], {
          host: 'ghe.corp.com',
          authenticated: true,
          username: 'ent-bob'
        })
      })
      expect(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder').value).toBe(
        'Draft on displayed github.com PR'
      )

      // Select enterprise PR, write an enterprise draft, switch Back to Branch (github.com),
      // then switch accounts on github.com -> enterprise draft MUST survive when returning!
      act(() => {
        setSelectedGitHubPr({
          workspacePath: '/ws-mixed',
          host: 'ghe.corp.com',
          owner: 'corp',
          repo: 'app',
          number: 7
        })
      })
      await waitFor(() => expect(screen.getByText('Enterprise Bound PR')).toBeTruthy())
      fireEvent.change(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder'), {
        target: { value: 'Unsent enterprise draft' }
      })

      act(() => {
        setSelectedGitHubPr(null)
      })
      await waitFor(() => expect(screen.getByText('Workspace Branch PR')).toBeTruthy())

      act(() => {
        emitMockPluginEvent(githubEvents.tokens['github.auth.changed'], {
          host: 'github.com',
          authenticated: true,
          username: 'gh-bob'
        })
      })
      expect(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder').value).toBe('')

      act(() => {
        setSelectedGitHubPr({
          workspacePath: '/ws-mixed',
          host: 'ghe.corp.com',
          owner: 'corp',
          repo: 'app',
          number: 7
        })
      })
      await waitFor(() => expect(screen.getByText('Enterprise Bound PR')).toBeTruthy())
      expect(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder').value).toBe(
        'Unsent enterprise draft'
      )
    } finally {
      setSelectedGitHubPr(null)
      persistMockState.clear()
    }
  })

  it('preserves configured prDefaultDraft=true on warm mounts when header pre-populated shared workspace query', async () => {
    mockWorkspaceStatus.mockResolvedValue(makeStatus({ pr: null, prDefaultDraft: true }))

    // Simulate GitHubHeaderControl populating the shared workspace status query BEFORE GitHubPrRightPanel mounts.
    function WarmHeaderProbe() {
      const q = useWorkspaceGitHubStatusQuery('/ws', 's1')
      return <output data-testid="warm-ready">{q.data ? 'ready' : 'loading'}</output>
    }

    const view = render(<WarmHeaderProbe />)
    await waitFor(() => expect(screen.getByTestId('warm-ready').textContent).toBe('ready'))

    view.rerender(
      <>
        <WarmHeaderProbe />
        <GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />
      </>
    )

    const draftCheckbox = await screen.findByRole<HTMLInputElement>('checkbox')
    expect(draftCheckbox.checked).toBe(true)
  })
})
