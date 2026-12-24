// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  type ButtonHTMLAttributes,
  createContext,
  type InputHTMLAttributes,
  type ReactNode,
  type TextareaHTMLAttributes,
  use,
  useState
} from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  AccountIssueDetail,
  AccountIssueList,
  AccountPullRequestDetail,
  AccountPullRequestInbox,
  AccountPullRequestItem,
  GhAuthStatus,
  MergePullRequestOutput
} from '../../server/rpcContract'
import { clearAllGitHubUiCaches, prDetailCache, prDetailCacheKey } from '../githubDataCache'
import { GitHubIssuesPage } from '../GitHubIssuesPage'
import { GitHubPrInboxPage } from '../GitHubPrInboxPage'
import { reviewDraftStore } from '../prReviewDraftStore'
import { findMarkdownTaskCheckboxOffset } from '../prReviewLogic'

const OID_1 = '1'.repeat(40)
const OID_2 = '2'.repeat(40)
const OID_BASE = '0'.repeat(40)
const OID_OLD = '9'.repeat(40)

const mockNotify = vi.fn()
const mockOpenExternalUrl = vi.fn()
const persistStore = new Map<string, unknown>()

const mockAuthStatus = vi.fn<() => Promise<GhAuthStatus>>()
const mockInboxList = vi.fn<(input: Record<string, unknown>) => Promise<AccountPullRequestInbox>>()
const mockInboxDetail = vi.fn<(input: Record<string, unknown>) => Promise<AccountPullRequestDetail | null>>()
const mockInboxDiff =
  vi.fn<(input: Record<string, unknown>) => Promise<{ diff: string; truncated: boolean; commitOid?: string }>>()
const mockInboxUpdate = vi.fn<(input: Record<string, unknown>) => Promise<{ ok: boolean }>>()
const mockInboxComment = vi.fn<(input: Record<string, unknown>) => Promise<{ ok: boolean }>>()
const mockInboxReview = vi.fn<(input: Record<string, unknown>) => Promise<{ ok: boolean }>>()
const mockInboxMerge = vi.fn<(input: Record<string, unknown>) => Promise<MergePullRequestOutput>>()
const mockInboxSetFileViewed = vi.fn<(input: Record<string, unknown>) => Promise<{ ok: boolean }>>()
const mockInboxSetReviewer = vi.fn<(input: Record<string, unknown>) => Promise<{ ok: boolean }>>()
const mockInboxReviewerCandidates =
  vi.fn<
    (input: Record<string, unknown>) => Promise<Array<{ login: string; avatarUrl: string | null; name: string | null }>>
  >()
const mockIssuesList = vi.fn<(input: Record<string, unknown>) => Promise<AccountIssueList>>()
const mockIssuesDetail = vi.fn<(input: Record<string, unknown>) => Promise<AccountIssueDetail | null>>()
const mockIssuesComment = vi.fn<(input: Record<string, unknown>) => Promise<{ ok: boolean }>>()

const mockRpcClient = {
  auth: {
    status: () => mockAuthStatus()
  },
  inbox: {
    list: (input: Record<string, unknown>) => mockInboxList(input),
    detail: (input: Record<string, unknown>) => mockInboxDetail(input),
    diff: (input: Record<string, unknown>) => mockInboxDiff(input),
    update: (input: Record<string, unknown>) => mockInboxUpdate(input),
    comment: (input: Record<string, unknown>) => mockInboxComment(input),
    review: (input: Record<string, unknown>) => mockInboxReview(input),
    replyThread: vi.fn(async () => ({ ok: true })),
    resolveThread: vi.fn(async () => ({ ok: true })),
    merge: (input: Record<string, unknown>) => mockInboxMerge(input),
    setDraft: vi.fn(async () => ({ ok: true })),
    setState: vi.fn(async () => ({ ok: true })),
    setReviewer: (input: Record<string, unknown>) => mockInboxSetReviewer(input),
    setLabel: vi.fn(async () => ({ ok: true })),
    reviewerCandidates: (input: Record<string, unknown>) => mockInboxReviewerCandidates(input),
    labelCandidates: vi.fn(async () => []),
    updateBranch: vi.fn(async () => ({ ok: true })),
    setAutoMerge: vi.fn(async () => ({ ok: true })),
    revert: vi.fn(async () => ({ number: 999, url: 'https://github.com/o/r/pull/999' })),
    deleteBranch: vi.fn(async () => ({ ok: true })),
    editComment: vi.fn(async () => ({ ok: true })),
    react: vi.fn(async () => ({ ok: true })),
    setFileViewed: (input: Record<string, unknown>) => mockInboxSetFileViewed(input)
  },
  issues: {
    list: (input: Record<string, unknown>) => mockIssuesList(input),
    detail: (input: Record<string, unknown>) => mockIssuesDetail(input),
    comment: (input: Record<string, unknown>) => mockIssuesComment(input),
    setState: vi.fn(async () => ({ ok: true })),
    toggleAssignee: vi.fn(async () => ({ ok: true })),
    toggleLabel: vi.fn(async () => ({ ok: true }))
  }
}

vi.mock('@cherrystudio/plugin-sdk/ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAgent: () => null,
  usePluginApi: () => null,
  useWindow: () => ({ notify: mockNotify, openExternalUrl: mockOpenExternalUrl }),
  usePersistCache: <T,>(key: string, initialValue: T) => {
    const [val, setVal] = useState<T>(() => (persistStore.has(key) ? (persistStore.get(key) as T) : initialValue))
    return [
      val,
      (next: T | ((prev: T) => T)) => {
        setVal((prev) => {
          const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next
          persistStore.set(key, resolved)
          return resolved
        })
      }
    ] as const
  },
  usePluginRpcClient: () => mockRpcClient,
  usePluginTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  }),
  PluginDiffView: ({
    source,
    lineAnnotations,
    renderAnnotation,
    onGutterAction
  }: {
    source: { filePath: string }
    lineAnnotations?: Array<{ metadata: unknown }>
    renderAnnotation?: (ann: { metadata: unknown }) => ReactNode
    onGutterAction?: (range: { start: number; side?: 'additions' | 'deletions'; end: number }) => void
  }) => (
    <div data-testid={`diff-view-${source.filePath}`} data-can-comment={String(Boolean(onGutterAction))}>
      {onGutterAction && (
        <button
          type="button"
          data-testid={`gutter-${source.filePath}`}
          onClick={() => onGutterAction({ start: 2, side: 'additions', end: 2 })}>
          Add comment
        </button>
      )}
      {(lineAnnotations ?? []).map((ann, idx) => (
        <div key={idx}>{renderAnnotation?.(ann)}</div>
      ))}
    </div>
  )
}))

vi.mock('../IssueMarkdownBody', () => ({
  IssueMarkdownBody: ({
    content,
    onToggleTask
  }: {
    content: string
    onOpenUrl: (url: string) => void
    onToggleTask?: (checkboxOffset: number, checked: boolean) => void
  }) => {
    const lines = content.split('\n')
    const items: Array<{ offset: number; checked: boolean; text: string }> = []
    let pos = 0
    for (let i = 0; i < lines.length; i++) {
      const m = /^([ \t]*[-+*] \[)([ xX])(\][ \t]+)(.*)$/.exec(lines[i])
      if (m) {
        const offset = findMarkdownTaskCheckboxOffset(content, { offset: pos, line: i + 1, column: 1 }, m[2] !== ' ')
        if (offset !== null) items.push({ offset, checked: m[2] !== ' ', text: m[4] })
      }
      pos += lines[i].length + 1
    }
    return (
      <div data-testid="markdown-body">
        <p>{content}</p>
        {items.map((item) => (
          <label key={item.offset}>
            <input
              type="checkbox"
              checked={item.checked}
              disabled={!onToggleTask}
              onChange={(e) => onToggleTask?.(item.offset, e.target.checked)}
            />
            <span>{item.text}</span>
          </label>
        ))}
      </div>
    )
  }
}))

vi.mock('@cherrystudio/ui', () => {
  const TabsContext = createContext<{ value?: string; onValueChange?: (val: string) => void }>({})
  const PopoverContext = createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => {}
  })
  const RadioContext = createContext<{ value?: string; onValueChange?: (val: string) => void }>({})

  const Button = ({
    children,
    type = 'button',
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & { size?: string; variant?: string }) => (
    <button type={type} {...props}>
      {children}
    </button>
  )
  const Badge = ({ children, className }: { children?: ReactNode; variant?: string; className?: string }) => (
    <span className={className}>{children}</span>
  )
  const Checkbox = ({
    checked,
    disabled,
    onCheckedChange
  }: {
    checked?: boolean
    disabled?: boolean
    className?: string
    size?: string
    onCheckedChange?: (next: boolean) => void
  }) => (
    <input
      type="checkbox"
      checked={Boolean(checked)}
      disabled={disabled}
      onChange={(e) => onCheckedChange?.(e.target.checked)}
    />
  )
  const DropdownMenu = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const DropdownMenuTrigger = ({ children }: { children?: ReactNode; asChild?: boolean }) => <span>{children}</span>
  const DropdownMenuContent = ({ children }: { children?: ReactNode; align?: string; className?: string }) => (
    <div>{children}</div>
  )
  const DropdownMenuItem = ({
    children,
    disabled,
    onSelect
  }: {
    children?: ReactNode
    disabled?: boolean
    className?: string
    onSelect?: () => void
  }) => (
    <button type="button" disabled={disabled} onClick={() => onSelect?.()}>
      {children}
    </button>
  )
  const DropdownMenuCheckboxItem = ({
    children,
    checked,
    onCheckedChange
  }: {
    children?: ReactNode
    checked?: boolean
    className?: string
    onCheckedChange?: (checked: boolean) => void
  }) => (
    <button type="button" onClick={() => onCheckedChange?.(!checked)}>
      {children}
    </button>
  )
  const DropdownMenuRadioGroup = ({
    children,
    value,
    onValueChange
  }: {
    children?: ReactNode
    value?: string
    onValueChange?: (val: string) => void
  }) => <RadioContext value={{ value, onValueChange }}>{children}</RadioContext>
  const DropdownMenuRadioItem = ({ children, value }: { children?: ReactNode; value: string; className?: string }) => {
    const { onValueChange } = use(RadioContext)
    return (
      <button type="button" onClick={() => onValueChange?.(value)}>
        {children}
      </button>
    )
  }
  const DropdownMenuSeparator = () => <hr />
  const DropdownMenuSub = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const DropdownMenuSubTrigger = ({ children }: { children?: ReactNode; className?: string }) => <div>{children}</div>
  const DropdownMenuSubContent = ({ children }: { children?: ReactNode; className?: string }) => <div>{children}</div>
  const Popover = ({
    children,
    open,
    onOpenChange
  }: {
    children?: ReactNode
    open?: boolean
    onOpenChange?: (next: boolean) => void
  }) => {
    const [internalOpen, setInternalOpen] = useState(false)
    const isControlled = open !== undefined
    const effectiveOpen = isControlled ? open : internalOpen
    const setOpen = (next: boolean) => {
      if (!isControlled) setInternalOpen(next)
      onOpenChange?.(next)
    }
    return <PopoverContext value={{ open: effectiveOpen, setOpen }}>{children}</PopoverContext>
  }
  const PopoverTrigger = ({ children }: { children?: ReactNode; asChild?: boolean }) => {
    const { open, setOpen } = use(PopoverContext)
    return <span onClick={() => setOpen(!open)}>{children}</span>
  }
  const PopoverContent = ({
    children
  }: {
    children?: ReactNode
    align?: string
    side?: string
    sideOffset?: number
    className?: string
  }) => {
    const { open } = use(PopoverContext)
    return open ? <div data-testid="popover-content">{children}</div> : null
  }
  const Tabs = ({
    children,
    value,
    onValueChange
  }: {
    children?: ReactNode
    value?: string
    className?: string
    onValueChange?: (val: string) => void
  }) => <TabsContext value={{ value, onValueChange }}>{children}</TabsContext>
  const TabsList = ({ children }: { children?: ReactNode; className?: string }) => <div>{children}</div>
  const TabsTrigger = ({ children, value }: { children?: ReactNode; value: string; className?: string }) => {
    const { onValueChange } = use(TabsContext)
    return (
      <button type="button" onClick={() => onValueChange?.(value)}>
        {children}
      </button>
    )
  }
  const TabsContent = ({ children, value }: { children?: ReactNode; value: string; className?: string }) => {
    const { value: active } = use(TabsContext)
    return active === value ? <div>{children}</div> : null
  }
  const Command = ({ children }: { children?: ReactNode; shouldFilter?: boolean }) => <div>{children}</div>
  const CommandInput = ({
    value,
    onValueChange,
    placeholder
  }: {
    value?: string
    placeholder?: string
    onValueChange?: (v: string) => void
  }) => <input value={value ?? ''} placeholder={placeholder} onChange={(e) => onValueChange?.(e.target.value)} />
  const CommandList = ({ children }: { children?: ReactNode; className?: string }) => <div>{children}</div>
  const CommandEmpty = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const CommandItem = ({
    children,
    onSelect
  }: {
    children?: ReactNode
    value?: string
    className?: string
    onSelect?: () => void
  }) => (
    <button type="button" onClick={() => onSelect?.()}>
      {children}
    </button>
  )
  const ResizablePanelGroup = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const ResizablePanel = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const ResizableHandle = () => <div />
  const ScrollArea = ({ children }: { children?: ReactNode; className?: string }) => <div>{children}</div>
  const Select = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const SelectContent = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const SelectItem = ({ children }: { children?: ReactNode; value?: string }) => <div>{children}</div>
  const SelectTrigger = ({ children }: { children?: ReactNode; className?: string }) => <div>{children}</div>
  const SelectValue = () => null
  const Separator = () => <hr />
  const Tooltip = ({ children }: { children?: ReactNode; content?: unknown; asChild?: boolean }) => <>{children}</>
  const Input = (props: InputHTMLAttributes<HTMLInputElement>) => <input {...props} />
  const Textarea = {
    Input: (props: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...props} />
  }

  return {
    Badge,
    Button,
    Checkbox,
    Command,
    CommandEmpty,
    CommandInput,
    CommandItem,
    CommandList,
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuSeparator,
    DropdownMenuSub,
    DropdownMenuSubContent,
    DropdownMenuSubTrigger,
    DropdownMenuTrigger,
    Input,
    Popover,
    PopoverContent,
    PopoverTrigger,
    ResizableHandle,
    ResizablePanel,
    ResizablePanelGroup,
    ScrollArea,
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
    Separator,
    Tabs,
    TabsContent,
    TabsList,
    TabsTrigger,
    Textarea,
    Tooltip
  }
})

function makePrItem(number: number, overrides?: Partial<AccountPullRequestItem>): AccountPullRequestItem {
  return {
    id: `PR_${number}`,
    owner: 'CherryHQ',
    repo: 'cherry-studio',
    nameWithOwner: 'CherryHQ/cherry-studio',
    number,
    title: `Pull Request ${number}`,
    url: `https://github.com/CherryHQ/cherry-studio/pull/${number}`,
    state: 'OPEN',
    isDraft: false,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-02T00:00:00Z',
    baseRefName: 'main',
    headRefName: `feat/${number}`,
    additions: 5,
    deletions: 1,
    changedFiles: 1,
    author: 'alice',
    authorAvatarUrl: null,
    reviewDecision: null,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    labels: [],
    requestedReviewers: [],
    checksState: 'SUCCESS',
    checksTotal: 1,
    checksPassed: 1,
    checksFailed: 0,
    checksPending: 0,
    commentsCount: 0,
    categories: ['authored'],
    ...overrides
  }
}

function makePrDetail(number: number, overrides?: Partial<AccountPullRequestDetail>): AccountPullRequestDetail {
  return {
    owner: 'CherryHQ',
    repo: 'cherry-studio',
    nameWithOwner: 'CherryHQ/cherry-studio',
    number,
    title: `Pull Request ${number}`,
    body: '',
    state: 'OPEN',
    isDraft: false,
    url: `https://github.com/CherryHQ/cherry-studio/pull/${number}`,
    headRefName: `feat/${number}`,
    baseRefName: 'main',
    author: 'alice',
    authorAvatarUrl: null,
    updatedAt: '2026-12-02T00:00:00Z',
    additions: 5,
    deletions: 1,
    changedFiles: 1,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    labels: [],
    reviewers: [],
    requestedReviewers: [],
    files: [{ path: 'src/a.ts', additions: 5, deletions: 1, changeType: 'MODIFIED', viewerViewedState: 'UNVIEWED' }],
    commits: [{ oid: OID_1, messageHeadline: 'feat: initial', committedDate: '2026-12-02T00:00:00Z', author: 'alice' }],
    checks: [
      {
        id: 'chk-1',
        name: 'ci',
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        normalizedState: 'SUCCESS',
        detailsUrl: null,
        runId: null,
        workflowName: null
      }
    ],
    reviews: [],
    reviewThreads: [],
    comments: [],
    id: `PR_${number}`,
    baseRefOid: OID_BASE,
    headRefOid: OID_1,
    headRefExists: true,
    isCrossRepository: false,
    viewerLogin: 'alice',
    viewerCanWrite: true,
    viewerCanUpdate: true,
    viewerCanUpdateBranch: false,
    viewerCanEnableAutoMerge: true,
    viewerCanDisableAutoMerge: false,
    autoMerge: null,
    allowedMergeMethods: ['squash', 'merge', 'rebase'],
    ...overrides
  }
}

function makeIssueDetail(number: number, overrides?: Partial<AccountIssueDetail>): AccountIssueDetail {
  return {
    owner: 'CherryHQ',
    repo: 'cherry-studio',
    nameWithOwner: 'CherryHQ/cherry-studio',
    number,
    title: `Issue ${number}`,
    body: 'Issue body',
    url: `https://github.com/CherryHQ/cherry-studio/issues/${number}`,
    state: 'OPEN',
    stateReason: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-02T00:00:00Z',
    author: 'alice',
    authorAvatarUrl: null,
    assignees: [],
    labels: [],
    comments: [],
    ...overrides
  }
}

describe('GitHubPrInboxPage & GitHubIssuesPage UI regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    persistStore.clear()
    clearAllGitHubUiCaches()

    mockAuthStatus.mockResolvedValue({
      installed: true,
      authenticated: true,
      binaryPath: '/opt/homebrew/bin/gh',
      version: '2.65.0',
      host: 'github.com',
      username: 'alice'
    })
    mockInboxUpdate.mockResolvedValue({ ok: true })
    mockInboxComment.mockResolvedValue({ ok: true })
    mockInboxReview.mockResolvedValue({ ok: true })
    mockInboxMerge.mockResolvedValue({ ok: true, status: 'merged', branchDeleted: true })
    mockInboxSetFileViewed.mockResolvedValue({ ok: true })
    mockInboxSetReviewer.mockResolvedValue({ ok: true })
    mockInboxReviewerCandidates.mockResolvedValue([])
    mockIssuesComment.mockResolvedValue({ ok: true })
  })

  afterEach(() => {
    cleanup()
    clearAllGitHubUiCaches()
  })

  it('keeps separate per-tab PR drafts, clears only submitted tab draft, passes requestedReviewers, and renders partial failures even when empty', async () => {
    mockInboxList.mockResolvedValue({
      viewerLogin: 'alice',
      viewerAvatarUrl: null,
      repositories: ['CherryHQ/cherry-studio'],
      items: [makePrItem(1), makePrItem(2)],
      hasNextPage: false,
      endCursor: null,
      partialFailures: [{ category: 'mentioned', message: 'HTTP 504' }],
      counts: { authored: 2, review_requested: 0, assigned: 0, mentioned: 0 }
    })
    mockInboxDetail.mockImplementation(async ({ number }) =>
      makePrDetail(Number(number), {
        reviewers: [
          { login: 'carol', avatarUrl: null, state: 'APPROVED' },
          { login: 'bob', avatarUrl: null, state: null }
        ],
        requestedReviewers: [{ login: 'bob', avatarUrl: null, state: null }]
      })
    )
    mockInboxReviewerCandidates.mockResolvedValue([
      { login: 'bob', avatarUrl: null, name: 'Bob' },
      { login: 'carol', avatarUrl: null, name: 'Carol' }
    ])

    render(<GitHubPrInboxPage />)

    await waitFor(() => expect(screen.getByLabelText('pr.reviewers.add')).toBeTruthy())
    expect(screen.getByTestId('github-pr-partial-warning')).toBeTruthy()

    // #20: Reviewer picker receives only requestedReviewers (bob), so clicking historical reviewer carol requests (true) instead of removing (false)
    fireEvent.click(screen.getByLabelText('pr.reviewers.add'))
    await waitFor(() => expect(screen.getByText('Carol')).toBeTruthy(), { timeout: 2_000 })
    fireEvent.click(screen.getByText('Carol'))
    expect(mockInboxSetReviewer).toHaveBeenCalledWith({
      owner: 'CherryHQ',
      repo: 'cherry-studio',
      number: 1,
      login: 'carol',
      requested: true
    })

    // #10: Separate comment drafts across PR #1 and PR #2
    fireEvent.click(screen.getByText('inbox.tabs.activity'))
    const composer1 = screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder')
    fireEvent.change(composer1, { target: { value: 'Draft on PR 1' } })

    fireEvent.click(screen.getByText('Pull Request 2'))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Pull Request 2' })).toBeTruthy())
    const composer2 = screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder')
    expect(composer2.value).toBe('')
    fireEvent.change(composer2, { target: { value: 'Draft on PR 2' } })

    // Submit comment on PR #2 -> clears PR #2 draft, retains PR #1 draft
    fireEvent.click(screen.getByRole('button', { name: 'pr.overview.post_comment' }))
    await waitFor(() =>
      expect(mockInboxComment).toHaveBeenCalledWith(expect.objectContaining({ number: 2, body: 'Draft on PR 2' }))
    )
    await waitFor(() =>
      expect(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder').value).toBe('')
    )

    fireEvent.click(screen.getByText('Pull Request 1'))
    await waitFor(() =>
      expect(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder').value).toBe(
        'Draft on PR 1'
      )
    )

    // Empty partial failure still shows warning banner
    mockInboxList.mockResolvedValueOnce({
      viewerLogin: 'alice',
      viewerAvatarUrl: null,
      repositories: [],
      items: [],
      hasNextPage: false,
      endCursor: null,
      partialFailures: [{ category: 'assigned', message: 'HTTP 502' }],
      counts: { authored: 0, review_requested: 0, assigned: 0, mentioned: 0 }
    })
    fireEvent.click(screen.getByLabelText('common.refresh'))
    await waitFor(() => expect(screen.getByText('inbox.empty')).toBeTruthy())
    expect(screen.getByTestId('github-pr-partial-warning')).toBeTruthy()
  })

  it('coalesces rapid consecutive task toggles sequentially, reconciles Viewed state, and prevents stale list responses from overwriting newer filters', async () => {
    let inboxCall = 0
    let resolveSlowFirst!: (val: AccountPullRequestInbox) => void
    mockInboxList.mockImplementation(() => {
      inboxCall += 1
      if (inboxCall === 1) {
        return new Promise<AccountPullRequestInbox>((resolve) => {
          resolveSlowFirst = resolve
        })
      }
      return Promise.resolve({
        viewerLogin: 'alice',
        viewerAvatarUrl: null,
        repositories: ['CherryHQ/cherry-studio'],
        items: [makePrItem(42, { title: 'Fresh Filtered PR' })],
        hasNextPage: false,
        endCursor: null,
        counts: { authored: 1, review_requested: 0, assigned: 0, mentioned: 0 }
      })
    })
    mockInboxDetail.mockResolvedValue(
      makePrDetail(42, {
        title: 'Fresh Filtered PR',
        body: '- [ ] First item\n- [ ] Second item'
      })
    )
    mockInboxDiff.mockResolvedValue({
      diff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n a\n+b',
      truncated: false,
      commitOid: OID_1
    })

    render(<GitHubPrInboxPage />)

    // Wait until the slow initial inbox.list request is actually in flight, then switch sort (#17)
    await waitFor(() => expect(mockInboxList).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByText('inbox.sort.created'))

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Fresh Filtered PR' })).toBeTruthy())

    // Resolve slow first request with stale PR -> must NOT overwrite Fresh Filtered PR
    await act(async () => {
      resolveSlowFirst({
        viewerLogin: 'alice',
        viewerAvatarUrl: null,
        repositories: [],
        items: [makePrItem(1, { title: 'Stale Old PR' })],
        hasNextPage: false,
        endCursor: null,
        counts: { authored: 1, review_requested: 0, assigned: 0, mentioned: 0 }
      })
    })
    expect(screen.queryByText('Stale Old PR')).toBeNull()
    expect(screen.getByRole('heading', { name: 'Fresh Filtered PR' })).toBeTruthy()

    // #7: Coalesce two rapid checkbox toggles before the first inbox.update resolves
    let resolveUpdate1!: (val: { ok: boolean }) => void
    let updateCall = 0
    mockInboxUpdate.mockImplementation(() => {
      updateCall += 1
      if (updateCall === 1) {
        return new Promise((resolve) => {
          resolveUpdate1 = resolve
        })
      }
      return Promise.resolve({ ok: true })
    })

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2))
    const [box1, box2] = screen.getAllByRole('checkbox')
    fireEvent.click(box1)
    fireEvent.click(box2)

    expect(mockInboxUpdate).toHaveBeenCalledTimes(1)
    expect(mockInboxUpdate).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ number: 42, body: '- [x] First item\n- [ ] Second item' })
    )

    await act(async () => {
      resolveUpdate1({ ok: true })
    })
    await waitFor(() => expect(mockInboxUpdate).toHaveBeenCalledTimes(2))
    expect(mockInboxUpdate).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ number: 42, body: '- [x] First item\n- [x] Second item' })
    )

    // #14: Viewed checkbox updates React detail state and prDetailCache so switching tabs preserves Viewed
    fireEvent.click(screen.getByText('inbox.tabs.code'))
    await waitFor(() => expect(screen.getByTestId('diff-view-src/a.ts')).toBeTruthy())

    const viewedCheckbox = screen
      .getByText('inbox.code.viewed')
      .closest('label')!
      .querySelector('input[type="checkbox"]') as HTMLInputElement
    expect(viewedCheckbox.checked).toBe(false)

    fireEvent.click(viewedCheckbox)
    await waitFor(() => expect(mockInboxSetFileViewed).toHaveBeenCalledWith(expect.objectContaining({ viewed: true })))

    const detailKey = prDetailCacheKey('github.com::alice', 'CherryHQ', 'cherry-studio', 42)
    expect(prDetailCache.get(detailKey)?.value.files[0]?.viewerViewedState).toBe('VIEWED')

    fireEvent.click(screen.getByText('pr.tabs.overview'))
    fireEvent.click(screen.getByText('inbox.tabs.code'))
    await waitFor(() =>
      expect(
        (
          screen
            .getByText('inbox.code.viewed')
            .closest('label')!
            .querySelector('input[type="checkbox"]') as HTMLInputElement
        ).checked
      ).toBe(true)
    )
  })

  it('offers an explicit admin force-merge flow when branch protection blocks the primary action', async () => {
    mockInboxList.mockResolvedValue({
      viewerLogin: 'alice',
      viewerAvatarUrl: null,
      repositories: ['CherryHQ/cherry-studio'],
      items: [makePrItem(8)],
      hasNextPage: false,
      endCursor: null,
      counts: { authored: 1, review_requested: 0, assigned: 0, mentioned: 0 }
    })
    mockInboxDetail.mockResolvedValue(
      makePrDetail(8, {
        mergeStateStatus: 'BLOCKED',
        viewerIsAdmin: true,
        viewerCanEnableAutoMerge: false
      })
    )

    render(<GitHubPrInboxPage />)
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Pull Request 8' })).toBeTruthy())

    fireEvent.click(screen.getByText('pr.merge.force_button'))
    await waitFor(() => expect(screen.getByText('pr.merge.force_confirm_short')).toBeTruthy())
    fireEvent.click(screen.getByText('pr.merge.force_confirm_short'))

    await waitFor(() =>
      expect(mockInboxMerge).toHaveBeenCalledWith(expect.objectContaining({ number: 8, bypassBranchProtection: true }))
    )
  })

  it('guards inline review drafting on commit/outdated diffs, blocks stale draft submit, shows distinct merge toasts, and resets on account switch or cache clear', async () => {
    mockInboxList.mockResolvedValue({
      viewerLogin: 'alice',
      viewerAvatarUrl: null,
      repositories: ['CherryHQ/cherry-studio'],
      items: [makePrItem(7)],
      hasNextPage: false,
      endCursor: null,
      counts: { authored: 1, review_requested: 0, assigned: 0, mentioned: 0 }
    })
    mockInboxDetail.mockResolvedValue(
      makePrDetail(7, {
        headRefOid: OID_2,
        commits: [
          { oid: OID_2, messageHeadline: 'feat: commit 2', committedDate: '2026-12-02T00:00:00Z', author: 'alice' }
        ]
      })
    )
    // Outdated diff (returns OID_1 while PR headRefOid is OID_2) -> inline drafting disabled (#2)
    mockInboxDiff.mockResolvedValue({
      diff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n a\n+b',
      truncated: false,
      commitOid: OID_1
    })

    const detailKey = prDetailCacheKey('github.com::alice', 'CherryHQ', 'cherry-studio', 7)
    reviewDraftStore.addComment(detailKey, {
      path: 'src/a.ts',
      line: 2,
      side: 'RIGHT',
      body: 'Stale inline draft',
      commitOid: OID_OLD
    })

    render(<GitHubPrInboxPage />)
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Pull Request 7' })).toBeTruthy())

    // #2: Code tab warns about outdated diff and disables gutter drafting
    fireEvent.click(screen.getByText('inbox.tabs.code'))
    await waitFor(() => expect(screen.getByText('inbox.code.diff_outdated_warning')).toBeTruthy())
    expect(screen.getByTestId('diff-view-src/a.ts').getAttribute('data-can-comment')).toBe('false')

    // Selecting single commit shows single-commit inline comment notice
    fireEvent.click(screen.getByText('feat: commit 2'))
    await waitFor(() => expect(screen.getByText('inbox.code.inline_comment_all_commits_only')).toBeTruthy())

    // #2: Review popover shows stale draft warning & blocks submit buttons
    fireEvent.click(screen.getByTestId('github-pr-review-trigger'))
    await waitFor(() => expect(screen.getByTestId('github-pr-stale-drafts-warning')).toBeTruthy())
    expect((screen.getByText('pr.review.approve').closest('button') as HTMLButtonElement).disabled).toBe(true)

    // #15: Merge outcomes (queued / merged + cleanupWarning / clean merged) emit distinct toasts and send headRefOid
    mockInboxMerge.mockResolvedValueOnce({ ok: true, status: 'queued' })
    fireEvent.click(screen.getByText('pr.merge.button'))
    await waitFor(() => expect(screen.getByText('pr.merge.confirm_short')).toBeTruthy())
    fireEvent.click(screen.getByText('pr.merge.confirm_short'))
    await waitFor(() =>
      expect(mockNotify).toHaveBeenCalledWith(
        expect.objectContaining({ level: 'info', title: 'toast.pr_merge_queued:{"number":7}' })
      )
    )
    expect(mockInboxMerge).toHaveBeenCalledWith(expect.objectContaining({ headRefOid: OID_2 }))

    mockInboxMerge.mockResolvedValueOnce({ ok: true, status: 'merged', cleanupWarning: 'Protected branch' })
    fireEvent.click(screen.getByText('pr.merge.button'))
    fireEvent.click(screen.getByText('pr.merge.confirm_short'))
    await waitFor(() =>
      expect(mockNotify).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'warn',
          title: 'toast.pr_merged_cleanup_warning:{"number":7}',
          description: 'Protected branch'
        })
      )
    )

    // #8: Account switch clears existing tabs & details cleanly
    mockAuthStatus.mockResolvedValueOnce({
      installed: true,
      authenticated: true,
      binaryPath: '/opt/homebrew/bin/gh',
      version: '2.65.0',
      host: 'github.com',
      username: 'bob'
    })
    mockInboxList.mockResolvedValueOnce({
      viewerLogin: 'bob',
      viewerAvatarUrl: null,
      repositories: [],
      items: [],
      hasNextPage: false,
      endCursor: null,
      counts: { authored: 0, review_requested: 0, assigned: 0, mentioned: 0 }
    })
    fireEvent.click(screen.getByLabelText('common.refresh'))
    await waitFor(() => expect(screen.getByText('@bob')).toBeTruthy())
    expect(screen.queryByRole('heading', { name: 'Pull Request 7' })).toBeNull()

    // #8: Host cache clear resets rendered page state immediately
    act(() => {
      clearAllGitHubUiCaches()
    })
    await waitFor(() => expect(screen.queryByText('@bob')).toBeNull())
  })

  it('closes the middle-clicked PR tab and shows the remaining PR', async () => {
    const user = userEvent.setup()
    mockInboxList.mockResolvedValue({
      viewerLogin: 'alice',
      viewerAvatarUrl: null,
      repositories: ['CherryHQ/cherry-studio'],
      items: [makePrItem(1), makePrItem(2)],
      hasNextPage: false,
      endCursor: null,
      partialFailures: [],
      counts: { authored: 2, review_requested: 0, assigned: 0, mentioned: 0 }
    })
    mockInboxDetail.mockImplementation(async ({ number }) => makePrDetail(Number(number)))

    render(<GitHubPrInboxPage />)

    await screen.findByRole('heading', { name: 'Pull Request 1' })
    await user.click(screen.getByRole('button', { name: /Pull Request 2/ }))
    await screen.findByRole('heading', { name: 'Pull Request 2' })

    const activeTab = screen.getByRole('button', { name: '#2' })
    await user.pointer({ target: activeTab, keys: '[MouseMiddle]' })
    expect(screen.queryByRole('button', { name: '#2' })).toBeNull()
    await screen.findByRole('heading', { name: 'Pull Request 1' })
  })

  it('closes background, active, and last issue tabs with the middle button', async () => {
    const user = userEvent.setup()
    mockIssuesList.mockResolvedValue({
      viewerLogin: 'alice',
      viewerAvatarUrl: null,
      repositories: ['CherryHQ/cherry-studio'],
      items: [101, 102].map((number) => ({ ...makeIssueDetail(number), id: `I_${number}`, commentsCount: 0 })),
      totalCount: 2
    })
    mockIssuesDetail.mockImplementation(async ({ number }) => makeIssueDetail(Number(number)))

    render(<GitHubIssuesPage />)

    await screen.findByRole('heading', { name: 'Issue 101' })
    await user.click(screen.getByRole('button', { name: /Issue 102/ }))
    await screen.findByRole('heading', { name: 'Issue 102' })

    const backgroundTab = screen.getByRole('button', { name: '#101' })
    await user.pointer({ target: backgroundTab, keys: '[MouseRight]' })
    expect(screen.getByRole('button', { name: '#101' })).toBeTruthy()
    await user.pointer({ target: backgroundTab, keys: '[MouseMiddle]' })
    expect(screen.queryByRole('button', { name: '#101' })).toBeNull()
    expect(screen.getByRole('heading', { name: 'Issue 102' })).toBeTruthy()

    await user.click(screen.getByRole('button', { name: /Issue 101/ }))
    await screen.findByRole('heading', { name: 'Issue 101' })

    const activeTab = screen.getByRole('button', { name: '#101' })
    expect(fireEvent.mouseDown(activeTab, { button: 1 })).toBe(false)
    expect(fireEvent.mouseUp(activeTab, { button: 1 })).toBe(false)
    await user.pointer({ target: activeTab, keys: '[MouseMiddle]' })
    expect(screen.queryByRole('button', { name: '#101' })).toBeNull()
    await screen.findByRole('heading', { name: 'Issue 102' })

    const lastTab = screen.getByRole('button', { name: '#102' })
    await user.pointer({ target: lastTab, keys: '[MouseMiddle]' })
    expect(screen.queryByRole('button', { name: '#102' })).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Issue 102' })).toBeNull()
  })

  it('tracks non-default issue stateFilter in filter badge and isolates comment drafts across issue tabs', async () => {
    mockIssuesList.mockResolvedValue({
      viewerLogin: 'alice',
      viewerAvatarUrl: null,
      repositories: ['CherryHQ/cherry-studio'],
      items: [
        {
          id: 'I_1',
          owner: 'CherryHQ',
          repo: 'cherry-studio',
          nameWithOwner: 'CherryHQ/cherry-studio',
          number: 101,
          title: 'Issue 101',
          url: 'https://github.com/CherryHQ/cherry-studio/issues/101',
          state: 'OPEN',
          stateReason: null,
          createdAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-02T00:00:00Z',
          author: 'alice',
          authorAvatarUrl: null,
          assignees: [],
          labels: [],
          commentsCount: 0
        },
        {
          id: 'I_2',
          owner: 'CherryHQ',
          repo: 'cherry-studio',
          nameWithOwner: 'CherryHQ/cherry-studio',
          number: 102,
          title: 'Issue 102',
          url: 'https://github.com/CherryHQ/cherry-studio/issues/102',
          state: 'OPEN',
          stateReason: null,
          createdAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-02T00:00:00Z',
          author: 'alice',
          authorAvatarUrl: null,
          assignees: [],
          labels: [],
          commentsCount: 0
        }
      ],
      totalCount: 2
    })
    mockIssuesDetail.mockImplementation(async ({ number }) => makeIssueDetail(Number(number)))

    render(<GitHubIssuesPage />)

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Issue 101' })).toBeTruthy())

    // #22: Switching stateFilter to CLOSED increments filter badge count to 1
    expect(screen.queryByText('1')).toBeNull()
    fireEvent.click(screen.getByText('inbox.state_filter.CLOSED'))
    await waitFor(() => {
      const filterBtn = screen.getByText('issues.filter_button').closest('button')!
      expect(filterBtn.textContent).toContain('1')
    })

    // #10: Independent per-tab issue comment drafts
    const box1 = screen.getByPlaceholderText<HTMLTextAreaElement>('issues.comment_placeholder')
    fireEvent.change(box1, { target: { value: 'Draft on issue 101' } })

    fireEvent.click(screen.getByText('Issue 102'))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Issue 102' })).toBeTruthy())
    const box2 = screen.getByPlaceholderText<HTMLTextAreaElement>('issues.comment_placeholder')
    expect(box2.value).toBe('')
    fireEvent.change(box2, { target: { value: 'Reply on issue 102' } })

    fireEvent.click(screen.getByRole('button', { name: 'pr.overview.post_comment' }))
    await waitFor(() =>
      expect(mockIssuesComment).toHaveBeenCalledWith(
        expect.objectContaining({ number: 102, body: 'Reply on issue 102' })
      )
    )

    fireEvent.click(screen.getByText('Issue 101'))
    await waitFor(() =>
      expect(screen.getByPlaceholderText<HTMLTextAreaElement>('issues.comment_placeholder').value).toBe(
        'Draft on issue 101'
      )
    )
  })
})
