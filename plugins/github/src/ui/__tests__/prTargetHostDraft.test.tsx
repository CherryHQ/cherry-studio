// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type {
  ButtonHTMLAttributes,
  InputHTMLAttributes,
  MouseEvent,
  ReactElement,
  ReactNode,
  TextareaHTMLAttributes
} from 'react'
import { cloneElement, isValidElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { gitProviderId, VCS_TARGET_BRANCH_CHANGED_EVENT } from '@cherrystudio/plugin-vcs/contract'

import type { AccountPullRequestDetail, PullRequestDetail, WorkspaceGitHubStatus } from '../../server/rpcContract'
import { getSelectedGitHubPr, parseSessionPrBindingKey, setSelectedGitHubPr } from '../events'
import { clearAllGitHubUiCaches, sessionOverviewPrKey } from '../githubDataCache'
import { GitHubHeaderControl } from '../GitHubHeaderControl'
import { GitHubPrRightPanel } from '../GitHubPrRightPanel'
import { GitHubPrSummarySection } from '../GitHubPrSummarySection'
import { IssueMarkdownBody } from '../IssueMarkdownBody'
import { clearMockPluginQueries, emitMockPluginEvent, useMockPluginQuery } from './mockPluginQuery'

const mockWorkspaceStatus = vi.fn()
const mockPrDetail = vi.fn()
const mockPrComment = vi.fn()
const mockPrReview = vi.fn()
const mockPrReplyThread = vi.fn()
const mockPrResolveThread = vi.fn()
const mockPrMerge = vi.fn()
const mockCheckLog = vi.fn()
const mockInboxDetail = vi.fn()
const mockInboxComment = vi.fn()
const mockInboxReview = vi.fn()
const mockInboxReplyThread = vi.fn()
const mockInboxResolveThread = vi.fn()
const mockInboxMerge = vi.fn()
const mockRunStacked = vi.fn()
const mockPull = vi.fn()
const mockNotify = vi.fn()
const mockOpenRightPanel = vi.fn()

let mockSessionsByPr: Record<string, readonly string[]> = {}
const eventListeners = new Set<(pluginId: string, event: string, payload: unknown) => void>()

function emitPluginEvent(pluginId: string, event: string, payload: unknown) {
  for (const listener of [...eventListeners]) listener(pluginId, event, payload)
  emitMockPluginEvent({ pluginId, event, visibility: 'public' }, payload)
}

const mockRpcClient = {
  workspace: {
    status: (...args: unknown[]) => mockWorkspaceStatus(...args)
  },
  pr: {
    detail: (...args: unknown[]) => mockPrDetail(...args),
    checkLog: (...args: unknown[]) => mockCheckLog(...args),
    review: (...args: unknown[]) => mockPrReview(...args),
    comment: (...args: unknown[]) => mockPrComment(...args),
    replyThread: (...args: unknown[]) => mockPrReplyThread(...args),
    resolveThread: (...args: unknown[]) => mockPrResolveThread(...args),
    merge: (...args: unknown[]) => mockPrMerge(...args)
  },
  inbox: {
    detail: (...args: unknown[]) => mockInboxDetail(...args),
    review: (...args: unknown[]) => mockInboxReview(...args),
    comment: (...args: unknown[]) => mockInboxComment(...args),
    replyThread: (...args: unknown[]) => mockInboxReplyThread(...args),
    resolveThread: (...args: unknown[]) => mockInboxResolveThread(...args),
    merge: (...args: unknown[]) => mockInboxMerge(...args)
  },
  action: {
    runStacked: (...args: unknown[]) => mockRunStacked(...args),
    pull: (...args: unknown[]) => mockPull(...args)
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

vi.mock('@cherrystudio/plugin-sdk/ui', async () => {
  const react = await import('react')
  return {
    useWindow: () => ({ notify: mockNotify, openExternalUrl: vi.fn(async () => {}) }),
    useAgent: () => ({ turns: { submit: vi.fn(async () => true) } }),
    usePluginEvent: (
      event: string | { readonly pluginId: string; readonly event: string },
      handler: (payload: unknown) => void
    ) => {
      react.useEffect(() => {
        const pluginId = typeof event === 'string' ? gitProviderId : event.pluginId
        const eventName = typeof event === 'string' ? event : event.event
        const wrapped = (pId: string, ev: string, payload: unknown) => {
          if (pId === pluginId && ev === eventName) handler(payload)
        }
        eventListeners.add(wrapped)
        return () => {
          eventListeners.delete(wrapped)
        }
      }, [event, handler])
    },
    usePersistCache: <T,>(key: string, initial: T) =>
      [key === 'pr_agent_sessions' ? (mockSessionsByPr as unknown as T) : initial, vi.fn()] as const,
    usePluginQuery: (opts: never) => useMockPluginQuery(opts),
    usePluginRpcClient: () => mockRpcClient,
    usePluginTranslation: () => ({ t: (key: string) => key })
  }
})

vi.mock('@cherrystudio/plugin-sdk/ui/agent', () => ({
  useAgentSessionActions: () => ({
    openRightPanel: mockOpenRightPanel,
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
  const Badge = ({ children }: { children?: ReactNode }) => <span>{children}</span>
  const Checkbox = ({ checked, onCheckedChange }: { checked?: boolean; onCheckedChange?: (next: boolean) => void }) => (
    <input type="checkbox" checked={Boolean(checked)} onChange={(e) => onCheckedChange?.(e.target.checked)} />
  )
  const Dialog = ({ children, open }: { children?: ReactNode; open?: boolean }) =>
    open ? <div data-testid="mock-dialog">{children}</div> : null
  const DropdownMenuTrigger = ({ children, asChild }: { children: ReactNode; asChild?: boolean }) => {
    if (asChild && isValidElement(children)) {
      const child = children as ReactElement<{ onClick?: (e: MouseEvent) => void }>
      // eslint-disable-next-line @eslint-react/no-clone-element -- test stub reproduces Radix asChild slot
      return cloneElement(child, {})
    }
    return <button type="button">{children}</button>
  }
  return {
    Badge,
    Button,
    Checkbox,
    Dialog,
    DialogContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
    DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    DropdownMenu: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DropdownMenuContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DropdownMenuItem: ({
      children,
      disabled,
      onSelect
    }: {
      children?: ReactNode
      disabled?: boolean
      onSelect?: () => void
    }) => (
      <button type="button" disabled={disabled} onClick={() => onSelect?.()}>
        {children}
      </button>
    ),
    DropdownMenuTrigger,
    Input: (props: InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
    Label: ({ children, htmlFor }: { children?: ReactNode; htmlFor?: string }) => (
      <label htmlFor={htmlFor}>{children}</label>
    ),
    Markdown: ({
      children,
      components
    }: {
      children?: string
      components?: { a?: (props: { href?: string; children?: ReactNode }) => ReactNode }
    }) => {
      const match = /\[([^\]]+)\]\(([^)]+)\)/.exec(children ?? '')
      if (match && components?.a) {
        return <div>{components.a({ href: match[2], children: match[1] })}</div>
      }
      return <div>{children}</div>
    },
    Popover: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    PopoverContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    PopoverTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    Separator: () => <hr />,
    Skeleton: () => <div />,
    Tabs: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    TabsContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    TabsList: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    TabsTrigger: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
    Textarea: {
      Input: (props: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...props} />
    },
    Tooltip: ({ children }: { children?: ReactNode }) => <>{children}</>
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
    targetBranch: 'main',
    isDefaultBranch: false,
    hasUpstream: true,
    ahead: 1,
    behind: 0,
    dirtyCount: 0,
    workingTreeClean: true,
    hasConflicts: false,
    ghInstalled: true,
    ghAuthenticated: true,
    prDefaultDraft: false,
    prDefaultMergeMethod: 'squash',
    pr: null,
    ...overrides
  }
}

function makeWorkspaceDetail(overrides?: Partial<PullRequestDetail>): PullRequestDetail {
  return {
    host: 'github.com',
    owner: 'CherryHQ',
    repo: 'cherry-studio',
    number: 20,
    title: 'Branch PR #20',
    body: 'Body B',
    state: 'OPEN',
    isDraft: false,
    url: 'https://github.com/CherryHQ/cherry-studio/pull/20',
    headRefName: 'feat/ui',
    baseRefName: 'main',
    author: 'bob',
    additions: 3,
    deletions: 1,
    changedFiles: 1,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    checks: [],
    reviews: [],
    reviewThreads: [],
    comments: [],
    ...overrides
  }
}

function makeAccountDetail(overrides?: Partial<AccountPullRequestDetail>): AccountPullRequestDetail {
  return {
    ...makeWorkspaceDetail({
      number: 10,
      title: 'Enterprise PR #10',
      url: 'https://ghe.example.com/corp/app/pull/10'
    }),
    host: 'ghe.example.com',
    owner: 'corp',
    repo: 'app',
    id: 'PR_10',
    nameWithOwner: 'corp/app',
    updatedAt: '2026-12-01T00:00:00Z',
    authorAvatarUrl: null,
    labels: [],
    reviewers: [],
    requestedReviewers: [],
    files: [],
    commits: [],
    baseRefOid: 'a'.repeat(40),
    headRefOid: 'b'.repeat(40),
    headRefExists: true,
    isCrossRepository: false,
    viewerLogin: 'alice',
    viewerCanWrite: true,
    viewerCanUpdate: true,
    viewerCanUpdateBranch: false,
    viewerCanEnableAutoMerge: false,
    viewerCanDisableAutoMerge: false,
    autoMerge: null,
    allowedMergeMethods: ['squash', 'merge', 'rebase'],
    ...overrides
  }
}

describe('GitHub UI C2/C3/C4 contracts', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    )
    clearAllGitHubUiCaches()
    clearMockPluginQueries()
    setSelectedGitHubPr(null)
    mockSessionsByPr = {}
    eventListeners.clear()
    mockWorkspaceStatus.mockReset()
    mockPrDetail.mockReset()
    mockPrComment.mockReset()
    mockPrReview.mockReset()
    mockPrReplyThread.mockReset()
    mockPrResolveThread.mockReset()
    mockPrMerge.mockReset()
    mockCheckLog.mockReset()
    mockInboxDetail.mockReset()
    mockInboxComment.mockReset()
    mockInboxReview.mockReset()
    mockInboxReplyThread.mockReset()
    mockInboxResolveThread.mockReset()
    mockInboxMerge.mockReset()
    mockRunStacked.mockReset()
    mockPull.mockReset()
    mockNotify.mockReset()
    mockOpenRightPanel.mockReset()
  })

  afterEach(() => {
    cleanup()
  })

  it('C2: Header Create PR dialog syncs confirmed target branch after VCS change and preserves manual override', async () => {
    let resolveConfirm!: (status: WorkspaceGitHubStatus) => void
    mockWorkspaceStatus
      .mockResolvedValueOnce(makeStatus({ targetBranch: 'main' }))
      .mockImplementationOnce(
        () =>
          new Promise<WorkspaceGitHubStatus>((resolve) => {
            resolveConfirm = resolve
          })
      )
      .mockResolvedValueOnce(makeStatus({ targetBranch: 'release-3' }))
    mockRunStacked.mockResolvedValue({ ok: true, branch: 'feat/ui', committed: false, pushed: true, summary: 'ok' })

    render(<GitHubHeaderControl scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'header.quick.create_pr' })).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: 'header.quick.create_pr' }))
    fireEvent.change(screen.getByLabelText('dialog.pr_title_label'), { target: { value: 'My PR' } })

    // While live status confirmation is in flight and user has not overridden base, submit must stay disabled.
    const submitBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'dialog.create_pr.submit' })
    expect(submitBtn.disabled).toBe(true)

    await act(async () => {
      resolveConfirm(makeStatus({ targetBranch: 'release-2' }))
    })
    await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('dialog.pr_base_label').value).toBe('release-2'))
    expect(submitBtn.disabled).toBe(false)

    // User manually overrides base branch; subsequent target branch event must NOT clobber the manual override.
    fireEvent.change(screen.getByLabelText('dialog.pr_base_label'), { target: { value: 'custom/manual-base' } })
    await act(async () => {
      emitPluginEvent(gitProviderId, VCS_TARGET_BRANCH_CHANGED_EVENT, {
        workspacePath: '/ws',
        sessionId: 's1',
        target: { ref: 'refs/heads/release-3', branchName: 'release-3', kind: 'local', remoteName: null }
      })
    })
    await waitFor(() => expect(mockWorkspaceStatus).toHaveBeenCalledTimes(3))
    expect(screen.getByLabelText<HTMLInputElement>('dialog.pr_base_label').value).toBe('custom/manual-base')

    fireEvent.click(submitBtn)
    await waitFor(() =>
      expect(mockRunStacked).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 's1',
          baseBranch: 'custom/manual-base'
        })
      )
    )
  })

  it('C2: RightPanel disables inline Create PR submit while refreshing after target branch change and submits confirmed target', async () => {
    let resolveRefreshed!: (status: WorkspaceGitHubStatus) => void
    mockWorkspaceStatus.mockResolvedValueOnce(makeStatus({ targetBranch: 'main' })).mockImplementationOnce(
      () =>
        new Promise<WorkspaceGitHubStatus>((resolve) => {
          resolveRefreshed = resolve
        })
    )
    mockRunStacked.mockResolvedValue({ ok: true, branch: 'feat/ui', committed: false, pushed: true, summary: 'opened' })

    render(<GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByLabelText('dialog.pr_title_label')).toBeTruthy())

    fireEvent.change(screen.getByLabelText('dialog.pr_title_label'), { target: { value: 'Release PR' } })
    const submitBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'dialog.create_pr.submit' })
    expect(submitBtn.disabled).toBe(false)

    act(() => {
      emitPluginEvent(gitProviderId, VCS_TARGET_BRANCH_CHANGED_EVENT, {
        workspacePath: '/ws',
        sessionId: 's1',
        target: { ref: 'refs/remotes/origin/release', branchName: 'release', kind: 'remote', remoteName: 'origin' }
      })
    })

    // During refresh after target change, submit button must be disabled so stale `main` cannot be submitted.
    await waitFor(() => expect(submitBtn.disabled).toBe(true))

    await act(async () => {
      resolveRefreshed(makeStatus({ targetBranch: 'release' }))
    })
    await waitFor(() => expect(submitBtn.disabled).toBe(false))

    fireEvent.click(submitBtn)
    await waitFor(() =>
      expect(mockRunStacked).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 's1',
          baseBranch: 'release'
        })
      )
    )
  })

  it('C3: Overview preserves enterprise host across binding parsing, deduplication, detail fetch, and PR selection', async () => {
    expect(parseSessionPrBindingKey('ghe.example.com::alice\0corp/app#42')).toEqual({
      host: 'ghe.example.com',
      owner: 'corp',
      repo: 'app',
      number: 42
    })
    expect(sessionOverviewPrKey({ host: 'github.com', owner: 'org', repo: 'app', number: 42 })).not.toBe(
      sessionOverviewPrKey({ host: 'ghe.example.com', owner: 'org', repo: 'app', number: 42 })
    )

    mockSessionsByPr = {
      'ghe.example.com::alice\0corp/app#42': ['s1']
    }
    mockWorkspaceStatus.mockResolvedValue(
      makeStatus({
        host: 'github.com',
        owner: 'corp',
        repo: 'app',
        pr: {
          number: 42,
          title: 'Public GitHub #42',
          state: 'OPEN',
          isDraft: false,
          url: 'https://github.com/corp/app/pull/42',
          headRefName: 'feat/pub',
          baseRefName: 'main',
          reviewDecision: null,
          checksTotal: 0,
          checksPassed: 0,
          checksFailed: 0,
          checksPending: 0
        }
      })
    )
    mockInboxDetail.mockResolvedValue(
      makeAccountDetail({
        host: 'ghe.example.com',
        owner: 'corp',
        repo: 'app',
        number: 42,
        title: 'Enterprise GHE #42'
      })
    )

    render(<GitHubPrSummarySection scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)

    await waitFor(() => expect(screen.getByText('Enterprise GHE #42')).toBeTruthy())
    expect(screen.getByText('Public GitHub #42')).toBeTruthy()
    expect(mockInboxDetail).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'ghe.example.com', owner: 'corp', repo: 'app', number: 42 }),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )

    fireEvent.click(screen.getByText('Enterprise GHE #42'))
    expect(getSelectedGitHubPr('/ws')).toEqual({
      workspacePath: '/ws',
      host: 'ghe.example.com',
      owner: 'corp',
      repo: 'app',
      number: 42
    })
  })

  it('C3: RightPanel forwards enterprise host on repo writes and blocks writes when host identity is unverified', async () => {
    setSelectedGitHubPr({
      workspacePath: '/ws',
      host: 'ghe.example.com',
      owner: 'corp',
      repo: 'app',
      number: 10
    })
    mockWorkspaceStatus.mockResolvedValue(makeStatus())
    mockInboxDetail.mockResolvedValue(makeAccountDetail())
    mockInboxComment.mockResolvedValue({ ok: true })
    mockInboxReview.mockResolvedValue({ ok: true })

    const { unmount } = render(
      <GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />
    )
    await waitFor(() => expect(screen.getByText('Enterprise PR #10')).toBeTruthy())

    fireEvent.change(screen.getByPlaceholderText('pr.overview.add_comment_placeholder'), {
      target: { value: 'GHE comment' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'pr.overview.post_comment' }))
    await waitFor(() =>
      expect(mockInboxComment).toHaveBeenCalledWith({
        host: 'ghe.example.com',
        owner: 'corp',
        repo: 'app',
        number: 10,
        body: 'GHE comment'
      })
    )

    fireEvent.change(screen.getByPlaceholderText('pr.review.placeholder'), { target: { value: 'GHE review' } })
    fireEvent.click(screen.getByRole('button', { name: 'pr.review.approve' }))
    await waitFor(() =>
      expect(mockInboxReview).toHaveBeenCalledWith({
        host: 'ghe.example.com',
        owner: 'corp',
        repo: 'app',
        number: 10,
        event: 'APPROVE',
        body: 'GHE review'
      })
    )
    unmount()

    // Now test an unverified repo-mode PR (no host on selection or detail): writable controls must be disabled.
    mockInboxComment.mockClear()
    mockInboxReview.mockClear()
    setSelectedGitHubPr({ workspacePath: '/ws', owner: 'corp', repo: 'app', number: 10 })
    mockInboxDetail.mockResolvedValue(makeAccountDetail({ host: undefined }))

    render(<GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByText('Enterprise PR #10')).toBeTruthy())

    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'pr.review.button' }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'pr.merge.button' }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'pr.overview.post_comment' }).disabled).toBe(true)
    expect(mockInboxComment).not.toHaveBeenCalled()
    expect(mockInboxReview).not.toHaveBeenCalled()
  })

  it('C3: IssueMarkdownBody preserves original URL for cross-host PR links while navigating same-host PR links in-app', () => {
    const onOpenPr = vi.fn()
    const onOpenUrl = vi.fn()

    const { rerender } = render(
      <IssueMarkdownBody
        content="[Cross-host](https://ghe.example.com/team/app/pull/42)"
        currentHost="github.com"
        onOpenPr={onOpenPr}
        onOpenUrl={onOpenUrl}
      />
    )
    fireEvent.click(screen.getByText('Cross-host'))
    expect(onOpenPr).not.toHaveBeenCalled()
    expect(onOpenUrl).toHaveBeenCalledWith('https://ghe.example.com/team/app/pull/42')

    onOpenPr.mockClear()
    onOpenUrl.mockClear()

    rerender(
      <IssueMarkdownBody
        content="[Same-host](https://github.com/CherryHQ/cherry-studio/pull/26479)"
        currentHost="github.com"
        onOpenPr={onOpenPr}
        onOpenUrl={onOpenUrl}
      />
    )
    fireEvent.click(screen.getByText('Same-host'))
    expect(onOpenUrl).not.toHaveBeenCalled()
    expect(onOpenPr).toHaveBeenCalledWith({
      host: 'github.com',
      owner: 'CherryHQ',
      repo: 'cherry-studio',
      number: 26479
    })
  })

  it('C4: isolates comment and review drafts by full PR identity across A -> B -> A switches', async () => {
    const prA = makeAccountDetail({
      host: 'ghe.example.com',
      owner: 'corp',
      repo: 'app',
      number: 10,
      title: 'PR A'
    })
    const prB = makeWorkspaceDetail({
      host: 'github.com',
      owner: 'CherryHQ',
      repo: 'cherry-studio',
      number: 20,
      title: 'PR B'
    })
    const wsStatus = makeStatus({
      pr: {
        number: 20,
        title: 'PR B',
        state: 'OPEN',
        isDraft: false,
        url: prB.url,
        headRefName: 'feat/ui',
        baseRefName: 'main',
        reviewDecision: null,
        checksTotal: 0,
        checksPassed: 0,
        checksFailed: 0,
        checksPending: 0
      }
    })

    setSelectedGitHubPr({
      workspacePath: '/ws',
      host: 'ghe.example.com',
      owner: 'corp',
      repo: 'app',
      number: 10
    })
    mockWorkspaceStatus.mockResolvedValue(wsStatus)
    mockInboxDetail.mockResolvedValue(prA)
    mockPrDetail.mockResolvedValue(prB)

    render(<GitHubPrRightPanel active panelId="github-pr" scope={{ sessionId: 's1', workspacePath: '/ws' } as never} />)
    await waitFor(() => expect(screen.getByText('PR A')).toBeTruthy())

    // Type drafts in PR A
    fireEvent.change(screen.getByPlaceholderText('pr.overview.add_comment_placeholder'), {
      target: { value: 'Comment draft for A' }
    })
    fireEvent.change(screen.getByPlaceholderText('pr.review.placeholder'), {
      target: { value: 'Review draft for A' }
    })

    // Click "Back to branch PR" to switch to PR B
    fireEvent.click(screen.getByRole('button', { name: 'details.pr.back_to_branch' }))
    await waitFor(() => expect(screen.getByText('PR B')).toBeTruthy())

    // PR B must start clean so PR A's drafts cannot accidentally be submitted to B
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder').value).toBe('')
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.review.placeholder').value).toBe('')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'pr.overview.post_comment' }).disabled).toBe(true)

    // Type distinct drafts in PR B
    fireEvent.change(screen.getByPlaceholderText('pr.overview.add_comment_placeholder'), {
      target: { value: 'Comment draft for B' }
    })
    fireEvent.change(screen.getByPlaceholderText('pr.review.placeholder'), {
      target: { value: 'Review draft for B' }
    })

    // Switch back to PR A -> PR A's drafts must still be preserved without clobbering PR B
    act(() => {
      setSelectedGitHubPr({
        workspacePath: '/ws',
        host: 'ghe.example.com',
        owner: 'corp',
        repo: 'app',
        number: 10
      })
    })
    await waitFor(() => expect(screen.getByText('PR A')).toBeTruthy())
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder').value).toBe(
      'Comment draft for A'
    )
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.review.placeholder').value).toBe('Review draft for A')

    // Switch back to PR B -> PR B's drafts are still preserved
    fireEvent.click(screen.getByRole('button', { name: 'details.pr.back_to_branch' }))
    await waitFor(() => expect(screen.getByText('PR B')).toBeTruthy())
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder').value).toBe(
      'Comment draft for B'
    )
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.review.placeholder').value).toBe('Review draft for B')
  })
})
