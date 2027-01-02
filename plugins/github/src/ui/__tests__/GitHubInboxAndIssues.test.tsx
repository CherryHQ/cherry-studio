// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  Activity,
  type ButtonHTMLAttributes,
  createContext,
  type InputHTMLAttributes,
  type ReactNode,
  type TextareaHTMLAttributes,
  use,
  useState
} from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryUI from '@cherrystudio/ui'

import type {
  AccountIssueCommentsPage,
  AccountIssueDetail,
  AccountIssueList,
  AccountIssueOverview,
  AccountPullRequestChecks,
  AccountPullRequestDetail,
  AccountPullRequestFiles,
  AccountPullRequestInbox,
  AccountPullRequestOverview,
  AccountPullRequestTimeline,
  GhAuthStatus,
  MergePullRequestOutput
} from '../../server/rpcContract'
import { GitHubIssuesPage } from '../GitHubIssuesPage'
import { GitHubPrReviewPopover } from '../GitHubPrComposer'
import { GitHubPrInboxPage } from '../GitHubPrInboxPage'
import { reviewDraftStore } from '../prReviewDraftStore'
import { findMarkdownTaskCheckboxOffset } from '../prReviewLogic'
import { reviewKey } from '../reviewView'
import {
  makeIssueDetail,
  makePrDetail,
  makePrItem,
  toIssueOverview,
  toPrChecks,
  toPrFiles,
  toPrOverview,
  toPrTimeline
} from './reviewModel'

const OID_1 = '1'.repeat(40)
const OID_2 = '2'.repeat(40)
const OID_OLD = '9'.repeat(40)

const mockNotify = vi.fn()
const mockOpenExternalUrl = vi.fn(async () => {})

const mockAuthStatus = vi.fn<() => Promise<GhAuthStatus>>()
const mockInboxList = vi.fn<(input: Record<string, unknown>) => Promise<AccountPullRequestInbox>>()
const mockInboxDetail = vi.fn<(input: Record<string, unknown>) => Promise<AccountPullRequestDetail | null>>()
const mockPrOverview = vi.fn<(input: Record<string, unknown>) => Promise<AccountPullRequestOverview | null>>()
const mockPrTimeline = vi.fn<(input: Record<string, unknown>) => Promise<AccountPullRequestTimeline | null>>()
const mockPrChecks = vi.fn<(input: Record<string, unknown>) => Promise<AccountPullRequestChecks | null>>()
const mockPrFiles = vi.fn<(input: Record<string, unknown>) => Promise<AccountPullRequestFiles | null>>()
const mockAgentSessions = vi.fn<(input: Record<string, unknown>) => Promise<string[]>>()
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
const mockIssuesOverview = vi.fn<(input: Record<string, unknown>) => Promise<AccountIssueOverview | null>>()
const mockIssuesComments = vi.fn<(input: Record<string, unknown>) => Promise<AccountIssueCommentsPage>>()
const mockIssuesComment = vi.fn<(input: Record<string, unknown>) => Promise<{ ok: boolean }>>()

const mockRpcClient = {
  list: {
    prefetch: vi.fn(async () => null),
    release: vi.fn(async () => null),
    view: vi.fn(async ({ view }: { view: unknown }) => {
      mockPage.data = { ...mockPage.data, view }
    })
  },
  pr: {
    overview: (input: Record<string, unknown>) => mockPrOverview(input),
    timeline: (input: Record<string, unknown>) => mockPrTimeline(input),
    checks: (input: Record<string, unknown>) => mockPrChecks(input),
    files: (input: Record<string, unknown>) => mockPrFiles(input),
    artifacts: vi.fn(),
    artifactCredential: vi.fn().mockResolvedValue('mock-credential')
  },
  agent: {
    sessions: (input: Record<string, unknown>) => mockAgentSessions(input)
  },
  auth: {
    status: mockAuthStatus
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
    overview: (input: Record<string, unknown>) => mockIssuesOverview(input),
    comments: (input: Record<string, unknown>) => mockIssuesComments(input),
    comment: (input: Record<string, unknown>) => mockIssuesComment(input),
    setState: vi.fn(async () => ({ ok: true })),
    toggleAssignee: vi.fn(async () => ({ ok: true })),
    toggleLabel: vi.fn(async () => ({ ok: true }))
  }
}

const mockPage = {
  data: { account: 'github.com::alice', view: undefined as unknown }
}
const mockPageWindow = { notify: mockNotify, openExternalUrl: mockOpenExternalUrl }
const mockTranslation = {
  t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
}
vi.mock('../pageApi', () => ({
  usePageInvalidation: (reload: () => void) => reload,
  useGitHubPage: () => mockPage,
  useWindow: () => mockPageWindow,
  useGitHubClient: () => mockRpcClient,
  usePluginTranslation: () => mockTranslation
}))

vi.mock('@cherrystudio/ui/diff', () => ({
  PatchDiff: ({
    patch,
    lineAnnotations,
    renderAnnotation,
    onGutterAction
  }: {
    patch: string
    lineAnnotations?: Array<{ metadata: unknown }>
    renderAnnotation?: (ann: { metadata: unknown }) => ReactNode
    onGutterAction?: (range: { start: number; side?: 'additions' | 'deletions'; end: number }) => void
  }) => (
    <div
      data-testid={`diff-view-${patch.split('+++ b/')[1].split('\n')[0]}`}
      data-can-comment={String(Boolean(onGutterAction))}>
      {onGutterAction && (
        <button
          type="button"
          data-testid={`gutter-${patch.split('+++ b/')[1].split('\n')[0]}`}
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

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const { Avatar, AvatarFallback, AvatarImage, Composer, ComposerFooter, ComposerInput, ComposerSubmit } =
    await importOriginal<typeof CherryUI>()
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
  const Skeleton = ({ className }: { className?: string }) => <div data-slot="skeleton" className={className} />
  const Tooltip = ({ children }: { children?: ReactNode; content?: unknown; asChild?: boolean }) => <>{children}</>
  const Input = (props: InputHTMLAttributes<HTMLInputElement>) => <input {...props} />
  const Textarea = {
    Input: (props: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...props} />
  }

  return {
    Avatar,
    AvatarFallback,
    AvatarImage,
    Badge,
    Button,
    Checkbox,
    Command,
    CommandEmpty,
    CommandInput,
    CommandItem,
    CommandList,
    Composer,
    ComposerFooter,
    ComposerInput,
    ComposerSubmit,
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
    Skeleton,
    Tabs,
    TabsContent,
    TabsList,
    TabsTrigger,
    Textarea,
    Tooltip
  }
})

describe('GitHubPrInboxPage & GitHubIssuesPage UI regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockPage.data = { account: 'github.com::alice', view: undefined }
    reviewDraftStore.clearAll()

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
    mockPrOverview.mockImplementation(async (input) => {
      const detail = await mockInboxDetail(input)
      return detail ? toPrOverview(detail) : null
    })
    mockPrTimeline.mockImplementation(async (input) => {
      const detail = await mockInboxDetail(input)
      return detail ? toPrTimeline(detail) : null
    })
    mockPrChecks.mockImplementation(async (input) => {
      const detail = await mockInboxDetail(input)
      return detail ? toPrChecks(detail) : null
    })
    mockPrFiles.mockImplementation(async (input) => {
      const detail = await mockInboxDetail(input)
      return detail ? toPrFiles(detail) : null
    })
    mockAgentSessions.mockResolvedValue([])
    mockIssuesOverview.mockImplementation(async (input) => {
      const detail = await mockIssuesDetail(input)
      return detail ? toIssueOverview(detail) : null
    })
    mockIssuesComments.mockResolvedValue({ comments: [], totalCount: 0, hasNextPage: false, endCursor: null })
  })

  afterEach(() => {
    cleanup()
    reviewDraftStore.clearAll()
  })

  it.each([
    ['Issue', 'switching tabs'],
    ['PR', 'switching tabs'],
    ['Issue', 'reopening the page'],
    ['PR', 'reopening the page']
  ] as const)('revalidates the %s list while retaining only mounted rows when %s', async (page, navigation) => {
    const isIssue = page === 'Issue'
    const Page = isIssue ? GitHubIssuesPage : GitHubPrInboxPage
    const viewer = { viewerLogin: 'alice', viewerAvatarUrl: null, repositories: ['CherryHQ/cherry-studio'] }
    const oldTitle = `Cached ${page}`
    const newTitle = `Updated ${page}`
    const visible = (
      <Activity mode="visible">
        <Page />
      </Activity>
    )
    const away =
      navigation === 'reopening the page' ? (
        <></>
      ) : (
        <Activity mode="hidden">
          <Page />
        </Activity>
      )
    const issueList = (title: string): AccountIssueList => ({
      ...viewer,
      items: [{ ...makeIssueDetail(1, { title }), id: 'I_1', commentsCount: 0 }],
      totalCount: 1
    })
    const prList = (title: string): AccountPullRequestInbox => ({
      ...viewer,
      items: [makePrItem(1, { title })],
      hasNextPage: false,
      endCursor: null,
      partialFailures: [],
      counts: { authored: 1, review_requested: 0, assigned: 0, mentioned: 0 }
    })
    mockIssuesDetail.mockResolvedValue(makeIssueDetail(1))
    mockInboxDetail.mockResolvedValue(makePrDetail(1))
    mockIssuesList.mockResolvedValue(issueList(oldTitle))
    mockInboxList.mockResolvedValue(prList(oldTitle))

    const { rerender } = render(visible)
    await screen.findByRole('button', { name: new RegExp(oldTitle) })
    // Initial mount skips redundant auth.status when readPage already provided an authenticated account.
    expect(mockAuthStatus).not.toHaveBeenCalled()
    rerender(away)

    const auth: GhAuthStatus = {
      installed: true,
      authenticated: true,
      binaryPath: '/opt/homebrew/bin/gh',
      version: '2.65.0',
      host: 'github.com',
      username: 'alice'
    }
    const isReopen = navigation === 'reopening the page'
    const pendingAuth = Promise.withResolvers<GhAuthStatus>()
    if (!isReopen) mockAuthStatus.mockImplementationOnce(() => pendingAuth.promise)

    const response = Promise.withResolvers<void>()
    if (isIssue) {
      mockIssuesList.mockImplementationOnce(async () => {
        await response.promise
        return issueList(newTitle)
      })
    } else {
      mockInboxList.mockImplementationOnce(async () => {
        await response.promise
        return prList(newTitle)
      })
    }
    const list = isIssue ? mockIssuesList : mockInboxList

    rerender(visible)
    const expectVisibleRows = () => {
      const row = screen.queryByRole<HTMLButtonElement>('button', { name: new RegExp(oldTitle) })
      if (isReopen) expect(row).toBeNull()
      else {
        expect(row?.disabled).toBe(false)
        if (!isIssue)
          expect(screen.getAllByRole<HTMLButtonElement>('button', { name: 'inbox.filter.all' })[0].disabled).toBe(true)
      }
    }
    expectVisibleRows()
    if (isReopen) {
      // Fresh mount skips auth.status and fetches the list directly.
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
      expect(mockAuthStatus).not.toHaveBeenCalled()
    } else {
      expect(list).toHaveBeenCalledTimes(1)
      pendingAuth.resolve(auth)
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    }
    expectVisibleRows()
    response.resolve()
    await screen.findByRole('button', { name: new RegExp(newTitle) })
    expect(screen.queryByRole('button', { name: new RegExp(oldTitle) })).toBeNull()

    if (!isReopen) {
      rerender(away)
      const staleAuth = Promise.withResolvers<GhAuthStatus>()
      const authCalls = mockAuthStatus.mock.calls.length
      mockAuthStatus.mockImplementationOnce(() => staleAuth.promise)
      rerender(visible)
      await waitFor(() => expect(mockAuthStatus).toHaveBeenCalledTimes(authCalls + 1))
      rerender(away)
      await act(async () => staleAuth.resolve(auth))
      expect(list).toHaveBeenCalledTimes(2)
    }
  })

  it('refreshes the loaded PR pages together and retains them if a refresh is incomplete', async () => {
    const user = userEvent.setup()
    const nextPage = Promise.withResolvers<void>()
    let version = 'Cached'
    const viewer = { viewerLogin: 'alice', viewerAvatarUrl: null, repositories: ['CherryHQ/cherry-studio'] }
    mockInboxList.mockImplementation(async ({ cursor }) => {
      if (version === 'Failed filter') throw new Error('Filtered refresh failed')
      const number = cursor ? 2 : 1
      if (cursor && version === 'Updated') await nextPage.promise
      return {
        ...viewer,
        items: version === 'Incomplete' ? [] : [makePrItem(number, { title: `${version} PR ${number}` })],
        hasNextPage: version !== 'Incomplete',
        endCursor: version === 'Incomplete' ? null : cursor ? 'next-cursor' : 'cursor',
        partialFailures:
          version === 'Incomplete' || (version === 'Cached' && cursor)
            ? [{ category: 'authored', message: 'Mock failure' }]
            : [],
        counts: { authored: 2, review_requested: 0, assigned: 0, mentioned: 0 }
      }
    })
    mockInboxDetail.mockResolvedValue(makePrDetail(1))
    const view = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <GitHubPrInboxPage />
      </Activity>
    )
    const { rerender } = render(view('visible'))
    await screen.findByRole('button', { name: /Cached PR 1/ })
    await user.click(screen.getByRole('button', { name: 'inbox.load_more' }))
    await screen.findByRole('button', { name: /Cached PR 2/ })

    version = 'Updated'
    rerender(view('hidden'))
    rerender(view('visible'))
    await waitFor(() => expect(mockInboxList).toHaveBeenCalledTimes(4))
    expect(mockInboxList.mock.lastCall?.[0].cursor).toBe('cursor')
    expect(mockInboxList.mock.lastCall?.[0]).not.toHaveProperty('force')
    expect(screen.getByRole('button', { name: /Cached PR 2/ })).toBeTruthy()
    nextPage.resolve()
    await screen.findByRole('button', { name: /Updated PR 2/ })
    expect(screen.getByRole('button', { name: /Updated PR 1/ })).toBeTruthy()

    version = 'Incomplete'
    rerender(view('hidden'))
    rerender(view('visible'))
    await screen.findByText(/inbox.partial_load_warning/)
    expect(screen.getByRole('button', { name: /Updated PR 1/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Updated PR 2/ })).toBeTruthy()

    version = 'Failed filter'
    await user.click(screen.getByRole('button', { name: 'inbox.sort.created' }))
    await screen.findByText('Filtered refresh failed')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'inbox.load_more' }).disabled).toBe(true)

    const bobInbox: AccountPullRequestInbox = {
      ...viewer,
      viewerLogin: 'bob',
      items: [makePrItem(3)],
      hasNextPage: false,
      endCursor: null,
      counts: { authored: 1, review_requested: 0, assigned: 0, mentioned: 0 }
    }
    mockInboxList.mockResolvedValueOnce(bobInbox).mockResolvedValueOnce(bobInbox)
    rerender(view('hidden'))
    rerender(view('visible'))
    await screen.findByText('@bob')
    expect(screen.queryByRole('button', { name: /Updated PR/ })).toBeNull()
    await user.click(screen.getByRole('button', { name: /Pull Request 3/ }))
    await screen.findByRole('button', { name: '#3' })
  })

  it('removes only the submitted review comments and keeps the next summary', async () => {
    const pending = Promise.withResolvers<boolean>()
    const line = { path: 'src/a.ts', line: 2, side: 'RIGHT' as const, commitOid: OID_1 }
    reviewDraftStore.setSummary('pr', 'First summary')
    reviewDraftStore.addComment('pr', { ...line, body: 'First comment' })
    render(
      <GitHubPrReviewPopover
        prKey="pr"
        headRefOid={OID_1}
        open
        onOpenChange={vi.fn()}
        submitting={false}
        onSubmitReview={() => pending.promise}
        t={(key) => key}
      />
    )
    fireEvent.click(screen.getByText('pr.review.comment'))
    fireEvent.change(screen.getByPlaceholderText('pr.review.placeholder'), { target: { value: 'Follow-up' } })
    act(() => reviewDraftStore.addComment('pr', { ...line, line: 3, body: 'Second comment' }))
    await act(async () => pending.resolve(true))

    expect(reviewDraftStore.get('pr')).toMatchObject({ summary: 'Follow-up', comments: [{ body: 'Second comment' }] })
  })

  it('keeps separate per-tab PR drafts, clears only submitted tab draft, passes requestedReviewers, and retains results when refreshing partially fails', async () => {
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

    // #10: Separate comment drafts across PR #1 and PR #2 (composer lives directly on Overview)
    const composer1 = screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder')
    fireEvent.change(composer1, { target: { value: 'Draft on PR 1' } })

    fireEvent.click(screen.getByText('Pull Request 2'))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Pull Request 2' })).toBeTruthy())
    const composer2 = screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder')
    expect(composer2.value).toBe('')
    fireEvent.change(composer2, { target: { value: 'Draft on PR 2' } })

    const pending = Promise.withResolvers<{ ok: boolean }>()
    mockInboxComment.mockReturnValueOnce(pending.promise)
    fireEvent.click(screen.getByRole('button', { name: 'pr.overview.post_comment' }))
    await waitFor(() =>
      expect(mockInboxComment).toHaveBeenCalledWith(expect.objectContaining({ number: 2, body: 'Draft on PR 2' }))
    )
    fireEvent.change(composer2, { target: { value: 'Follow-up on PR 2' } })
    await act(async () => pending.resolve({ ok: true }))
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder').value).toBe(
      'Follow-up on PR 2'
    )

    fireEvent.click(screen.getByRole('button', { name: 'pr.overview.post_comment' }))
    await waitFor(() =>
      expect(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder').value).toBe('')
    )

    fireEvent.click(screen.getByText('Pull Request 1'))
    await waitFor(() =>
      expect(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder').value).toBe(
        'Draft on PR 1'
      )
    )

    // An empty partial response cannot prove the previous results disappeared.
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
    await waitFor(() => expect(screen.getByTestId('github-pr-partial-warning').textContent).toContain('assigned'))
    expect(screen.queryByText('inbox.empty')).toBeNull()
    expect(screen.getByRole('button', { name: /Pull Request 1/ })).toBeTruthy()
  })

  it('coalesces rapid consecutive task toggles sequentially, reconciles Viewed state, and prevents stale list responses from overwriting newer filters', async () => {
    const user = userEvent.setup()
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

    // Search can change while the initial list request is still in flight.
    await waitFor(() => expect(mockInboxList).toHaveBeenCalledTimes(1))
    await user.type(screen.getByPlaceholderText('inbox.search_placeholder'), 'fresh')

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

    // Switching tabs preserves the local change until the next server read.
    fireEvent.click(await screen.findByText('inbox.tabs.code'))
    await waitFor(() => expect(screen.getByTestId('diff-view-src/a.ts')).toBeTruthy())

    const viewedCheckbox = screen
      .getByText('inbox.code.viewed')
      .closest('label')!
      .querySelector('input[type="checkbox"]') as HTMLInputElement
    expect(viewedCheckbox.checked).toBe(false)

    fireEvent.click(viewedCheckbox)
    await waitFor(() => expect(mockInboxSetFileViewed).toHaveBeenCalledWith(expect.objectContaining({ viewed: true })))

    await waitFor(() => expect(viewedCheckbox.checked).toBe(true))
    fireEvent.click(screen.getByText('pr.tabs.overview'))
    fireEvent.click(await screen.findByText('inbox.tabs.code'))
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

  it('loads reports on demand, retries separately from PR detail and isolates HTML from the host', async () => {
    const user = userEvent.setup()
    mockInboxList.mockResolvedValue({
      viewerLogin: 'alice',
      viewerAvatarUrl: null,
      repositories: ['CherryHQ/cherry-studio'],
      items: [makePrItem(8)],
      hasNextPage: false,
      endCursor: null,
      counts: { authored: 1, review_requested: 0, assigned: 0, mentioned: 0 }
    })
    mockInboxDetail.mockResolvedValue(makePrDetail(8, { host: 'github.com', headRefOid: 'a'.repeat(40) }))
    const html = '<p>Demo</p><script>throw 1</script>'
    mockRpcClient.pr.artifacts
      .mockRejectedValueOnce(new Error('Forbidden'))
      .mockResolvedValueOnce({
        reports: [
          {
            number: 1,
            name: 'verification',
            type: 'generic',
            body: '# Results',
            commitOid: 'a'.repeat(40),
            author: 'alice'
          },
          { number: 2, name: 'demo', type: 'embedded_html', body: html, commitOid: null, author: null }
        ]
      })
      .mockResolvedValueOnce({ reports: [] })
    render(<GitHubPrInboxPage />)
    const tab = await screen.findByText('pr.tabs.artifacts')
    expect(mockRpcClient.pr.artifacts).not.toHaveBeenCalled()
    await user.click(tab)
    expect(await screen.findByText('pr.artifacts.error')).toBeTruthy()
    const artifacts = within(screen.getByRole('region', { name: 'pr.tabs.artifacts' }))
    await user.click(artifacts.getByRole('button', { name: 'pr.open_in_browser' }))
    expect(mockOpenExternalUrl).toHaveBeenCalledWith('https://github.com/CherryHQ/cherry-studio/pull/8/artifacts')
    await user.click(screen.getByText('common.retry'))
    expect(await screen.findByText('# Results')).toBeTruthy()
    expect(artifacts.queryByText('Markdown')).toBeNull()
    await user.click(artifacts.getByText('pr.artifacts.source'))
    expect(artifacts.getByText('Markdown')).toBeTruthy()
    await user.click(artifacts.getByText('pr.artifacts.preview'))
    expect(artifacts.queryByText('Markdown')).toBeNull()
    expect(mockRpcClient.pr.artifacts.mock.lastCall?.[0]).toMatchObject({ number: 8, headRefOid: 'a'.repeat(40) })
    expect(screen.getByText('aaaaaaa')).toBeTruthy()
    await user.click(screen.getByText('demo'))
    expect(screen.getByText('pr.artifacts.unbound')).toBeTruthy()
    const preview = screen.getAllByTitle('demo').find((el) => el instanceof HTMLIFrameElement)
    expect(preview?.getAttribute('sandbox')).toBe('')
    expect(preview?.getAttribute('srcdoc')).toContain("default-src 'none'")
    await user.click(screen.getByText('pr.artifacts.source'))
    expect(screen.getByText(html)).toBeTruthy()
    expect(artifacts.getByText('HTML')).toBeTruthy()
    expect(artifacts.queryByRole('button', { name: 'pr.open_in_browser' })).toBeNull()
    await user.click(artifacts.getByRole('button', { name: /pr.artifacts.open.*demo/ }))
    expect(mockOpenExternalUrl).toHaveBeenCalledWith('https://github.com/CherryHQ/cherry-studio/pull/8/artifacts/2')
    await user.click(artifacts.getByRole('button', { name: 'pr.artifacts.refresh' }))
    expect(await screen.findByText('pr.artifacts.empty')).toBeTruthy()
    expect(screen.queryByText(html)).toBeNull()
    await user.click(screen.getByText('pr.tabs.overview'))
    mockRpcClient.pr.artifacts.mockResolvedValueOnce({ reports: [] })
    await user.click(screen.getByText('pr.tabs.artifacts'))
    expect(await screen.findByText('pr.artifacts.empty')).toBeTruthy()
    expect(mockRpcClient.pr.artifacts.mock.lastCall?.[0].force).toBeUndefined()
  })

  it('keeps a late artifact response from replacing the next PR’s report', async () => {
    mockInboxList.mockResolvedValue({
      viewerLogin: 'alice',
      viewerAvatarUrl: null,
      repositories: ['CherryHQ/cherry-studio'],
      items: [makePrItem(1), makePrItem(2)],
      hasNextPage: false,
      endCursor: null,
      counts: { authored: 2, review_requested: 0, assigned: 0, mentioned: 0 }
    })
    mockInboxDetail.mockImplementation(async ({ number }) => makePrDetail(Number(number), { host: 'github.com' }))
    const first = Promise.withResolvers<{ reports: unknown[] }>()
    const report = { number: 1, type: 'generic', name: 'verification', author: null, commitOid: null }
    mockRpcClient.pr.artifacts.mockImplementation(({ number }) =>
      number === 1 ? first.promise : Promise.resolve({ reports: [{ ...report, body: 'Second report' }] })
    )
    render(<GitHubPrInboxPage />)
    fireEvent.click(await screen.findByText('pr.tabs.artifacts'))
    await screen.findByText('common.loading')
    fireEvent.click(screen.getByText('pr.tabs.overview'))
    fireEvent.click(screen.getByText('pr.tabs.artifacts'))
    expect(mockRpcClient.pr.artifacts).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByText('Pull Request 2'))
    await screen.findByText('Second report')
    await act(async () => first.resolve({ reports: [{ ...report, body: 'First report' }] }))
    expect(screen.getByText('Second report')).toBeTruthy()
    expect(screen.queryByText('First report')).toBeNull()
  })

  it('offers an explicit admin force-merge flow when branch protection blocks the primary action', async () => {
    const user = userEvent.setup()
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

    await user.click(await screen.findByRole('button', { name: 'pr.merge.force_button' }))
    await user.click(await screen.findByRole('button', { name: 'pr.merge.force_confirm_short' }))

    await waitFor(() =>
      expect(mockInboxMerge).toHaveBeenCalledWith(expect.objectContaining({ number: 8, bypassBranchProtection: true }))
    )
  })

  it('guards inline review drafting on commit/outdated diffs, blocks stale draft submit, shows distinct merge toasts, and resets on account switch', async () => {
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

    const detailKey = reviewKey('github.com::alice', 'CherryHQ', 'cherry-studio', 7)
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
    fireEvent.click(await screen.findByText('inbox.tabs.code'))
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

  it('restores PR query preferences for the confirmed account and keeps the selected view across accounts', async () => {
    const user = userEvent.setup()
    const repo = 'CherryHQ/cherry-studio'
    mockInboxList.mockResolvedValue({
      viewerLogin: 'alice',
      viewerAvatarUrl: null,
      repositories: [repo],
      items: [
        makePrItem(17, {
          categories: ['authored', 'assigned'],
          labels: [{ name: 'bug', color: 'd73a4a' }],
          reviewDecision: 'APPROVED'
        })
      ],
      hasNextPage: false,
      endCursor: null,
      counts: { authored: 1, review_requested: 0, assigned: 1, mentioned: 0 }
    })
    mockInboxDetail.mockResolvedValue(makePrDetail(17))

    const original = render(<GitHubPrInboxPage />)
    await screen.findByRole('heading', { name: 'Pull Request 17' })
    const initialRequest = mockInboxList.mock.calls[0][0]
    await user.click(screen.getByRole('button', { name: 'inbox.state_filter.CLOSED' }))
    await user.click(screen.getByRole('button', { name: 'inbox.category.assigned' }))
    await user.click(screen.getByRole('button', { name: 'inbox.filter.menu.draft_hide' }))
    await user.click(screen.getByRole('button', { name: /^CherryHQ\/cherry-studio 1$/ }))
    await user.click(screen.getByRole('button', { name: /\balice 1$/ }))
    await user.click(screen.getByRole('button', { name: /^bug 1$/ }))
    await user.click(screen.getByRole('button', { name: 'details.pr.review_approved' }))
    await user.click(screen.getByRole('button', { name: 'inbox.filter.menu.checks_passing' }))
    await user.click(screen.getByRole('button', { name: 'inbox.sort.created' }))
    await user.click(screen.getByRole('button', { name: 'inbox.view.stack_label' }))
    const saved = expect.objectContaining({
      state: 'CLOSED',
      filter: 'assigned',
      sort: 'created',
      repo,
      author: 'alice',
      labels: ['bug'],
      draft: 'hide',
      review: 'APPROVED',
      checks: 'SUCCESS'
    })
    await waitFor(() => expect(mockInboxList).toHaveBeenLastCalledWith(saved))

    original.unmount()
    mockInboxList.mockClear()
    const reopened = render(<GitHubPrInboxPage />)
    await waitFor(() => expect(mockInboxList).toHaveBeenNthCalledWith(1, saved))
    expect(screen.getByRole('button', { name: 'inbox.view.stack' })).toBeTruthy()

    reopened.unmount()
    const alice = await mockAuthStatus()
    mockAuthStatus.mockResolvedValue({ ...alice, host: 'github.example.com' })
    mockPage.data = { account: 'github.example.com::alice', view: undefined }
    mockInboxList.mockClear()
    render(<GitHubPrInboxPage />)
    await waitFor(() => expect(mockInboxList).toHaveBeenNthCalledWith(1, initialRequest))
    expect(screen.getByRole('button', { name: 'inbox.view.grouped' })).toBeTruthy()
  })

  it('restores issue list preferences for the signed-in account', async () => {
    const user = userEvent.setup()
    const repo = 'CherryHQ/cherry-studio'
    const issue = makeIssueDetail(101, { labels: [{ name: 'bug', color: 'd73a4a' }] })
    mockIssuesList.mockResolvedValue({
      viewerLogin: 'alice',
      viewerAvatarUrl: null,
      repositories: [repo],
      items: [{ ...issue, id: 'I_101', commentsCount: 0 }],
      totalCount: 1
    })
    mockIssuesDetail.mockResolvedValue(issue)

    const { unmount } = render(<GitHubIssuesPage />)
    await screen.findByRole('heading', { name: 'Issue 101' })
    const unconfiguredRequest = mockIssuesList.mock.calls[0][0]
    await user.click(screen.getByRole('button', { name: repo }))
    await user.click(screen.getByRole('button', { name: 'inbox.state_filter.CLOSED' }))
    await user.click(screen.getByRole('button', { name: 'inbox.sort.created' }))
    await user.click(screen.getByRole('button', { name: 'inbox.view.flat_label' }))
    const issueRow = screen.getByRole('button', { name: /Issue 101/ })
    await user.click(within(issueRow).getByRole('button', { name: 'bug' }))
    const filteredRequest = expect.objectContaining({
      scope: 'repo',
      repo,
      label: 'bug',
      state: 'CLOSED',
      sort: 'created'
    })
    await waitFor(() => expect(mockIssuesList).toHaveBeenLastCalledWith(filteredRequest))

    unmount()
    reviewDraftStore.clearAll()
    mockIssuesList.mockClear()
    const reopened = render(<GitHubIssuesPage />)

    await waitFor(() => expect(mockIssuesList).toHaveBeenNthCalledWith(1, filteredRequest))
    expect(screen.getByRole('button', { name: 'inbox.view.flat' })).toBeTruthy()

    reopened.unmount()
    const savedAliceView = mockPage.data.view
    const aliceAuth = await mockAuthStatus()
    mockAuthStatus.mockResolvedValue({ ...aliceAuth, host: 'github.example.com' })
    mockPage.data = { account: 'github.example.com::alice', view: undefined }
    mockIssuesList.mockClear()
    const otherHost = render(<GitHubIssuesPage />)
    await waitFor(() => expect(mockIssuesList).toHaveBeenNthCalledWith(1, unconfiguredRequest))

    otherHost.unmount()
    mockIssuesList.mockClear()
    const bobAuth = { ...aliceAuth, username: 'bob' }
    mockAuthStatus.mockResolvedValue(bobAuth)
    mockPage.data = { account: 'github.com::bob', view: undefined }
    mockIssuesList.mockResolvedValue({
      viewerLogin: 'bob',
      viewerAvatarUrl: null,
      repositories: [],
      items: [],
      totalCount: 0
    })
    const otherAccount = render(<GitHubIssuesPage />)

    await waitFor(() => expect(mockIssuesList).toHaveBeenNthCalledWith(1, unconfiguredRequest))

    otherAccount.unmount()
    mockPage.data = { account: 'github.com::alice', view: savedAliceView }
    reviewDraftStore.clearAll()
    mockIssuesList.mockClear()
    // The list can detect an account switch before the cached auth status catches up.
    mockAuthStatus.mockResolvedValue(bobAuth)
    mockIssuesList.mockResolvedValue({
      viewerLogin: 'alice',
      viewerAvatarUrl: null,
      repositories: [repo],
      items: [],
      totalCount: 0
    })
    render(<GitHubIssuesPage />)
    await waitFor(() => expect(mockIssuesList).toHaveBeenLastCalledWith(filteredRequest))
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

    const pending = Promise.withResolvers<{ ok: boolean }>()
    mockIssuesComment.mockReturnValueOnce(pending.promise)
    fireEvent.click(screen.getByRole('button', { name: 'pr.overview.post_comment' }))
    await waitFor(() =>
      expect(mockIssuesComment).toHaveBeenCalledWith(
        expect.objectContaining({ number: 102, body: 'Reply on issue 102' })
      )
    )

    fireEvent.change(box2, { target: { value: 'Follow-up on issue 102' } })
    await act(async () => pending.resolve({ ok: true }))
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>('issues.comment_placeholder').value).toBe(
      'Follow-up on issue 102'
    )

    fireEvent.click(screen.getByText('Issue 101'))
    await waitFor(() =>
      expect(screen.getByPlaceholderText<HTMLTextAreaElement>('issues.comment_placeholder').value).toBe(
        'Draft on issue 101'
      )
    )
  })

  it('revalidates multi-page inbox and refreshes mounted PR detail from the page refresh button', async () => {
    const viewer = { viewerLogin: 'alice', viewerAvatarUrl: null, repositories: ['CherryHQ/cherry-studio'] }
    let page1Version = 1
    let detailVersion = 1

    mockInboxList.mockImplementation(async (input: Record<string, unknown>) => {
      if (!input.cursor) {
        return {
          ...viewer,
          items: [
            makePrItem(201, {
              title: `Page 1 PR v${page1Version}`,
              author: 'alice'
            })
          ],
          hasNextPage: true,
          endCursor: 'cursor-page-2',
          partialFailures: [],
          counts: { authored: 2, review_requested: 0, assigned: 0, mentioned: 0 }
        }
      }
      return {
        ...viewer,
        items: [
          makePrItem(202, {
            title: 'Page 2 PR',
            author: 'bob'
          })
        ],
        hasNextPage: false,
        endCursor: null,
        partialFailures: [],
        counts: { authored: 2, review_requested: 0, assigned: 0, mentioned: 0 }
      }
    })

    mockInboxDetail.mockImplementation(async (input: Record<string, unknown>) =>
      makePrDetail(Number(input.number), {
        title: `Page 1 PR v${detailVersion}`,
        body: `Detail body v${detailVersion}`
      })
    )

    render(<GitHubPrInboxPage />)

    await waitFor(() => expect(screen.getByText('Detail body v1')).toBeTruthy())

    // Load page 2 so two pages are currently displayed.
    fireEvent.click(screen.getByRole('button', { name: 'inbox.load_more' }))
    await waitFor(() => expect(screen.getByText('Page 2 PR')).toBeTruthy())

    page1Version = 2
    detailVersion = 2
    fireEvent.click(screen.getAllByRole('button', { name: 'common.refresh' })[0])

    await waitFor(() => expect(screen.getByText('Detail body v2')).toBeTruthy())
    await waitFor(() => expect(screen.getByRole('button', { name: /Page 1 PR v2/ })).toBeTruthy())
    expect(screen.getByRole('button', { name: /Page 2 PR/ })).toBeTruthy()
    expect(mockPrOverview.mock.lastCall?.[0].number).toBe(201)
    expect(mockPrOverview.mock.lastCall?.[0]).not.toHaveProperty('force')
  })

  it('fences out-of-order overlapping PR detail refreshes', async () => {
    const viewer = { viewerLogin: 'alice', viewerAvatarUrl: null, repositories: ['CherryHQ/cherry-studio'] }
    mockInboxList.mockResolvedValue({
      ...viewer,
      items: [makePrItem(301, { title: 'Race PR', author: 'alice' })],
      hasNextPage: false,
      endCursor: null,
      partialFailures: [],
      counts: { authored: 1, review_requested: 0, assigned: 0, mentioned: 0 }
    })

    const detailA = Promise.withResolvers<AccountPullRequestOverview>()
    const detailB = Promise.withResolvers<AccountPullRequestOverview>()
    let detailCall = 0
    mockPrOverview.mockImplementation(async () => {
      detailCall += 1
      if (detailCall === 1) return toPrOverview(makePrDetail(301, { title: 'Race PR', body: 'Initial body' }))
      if (detailCall === 2) return detailA.promise
      return detailB.promise
    })
    mockPrTimeline.mockResolvedValue(toPrTimeline(makePrDetail(301)))

    render(<GitHubPrInboxPage />)
    await waitFor(() => expect(screen.getByText('Initial body')).toBeTruthy())

    fireEvent.click(screen.getAllByRole('button', { name: 'common.refresh' })[0])
    await waitFor(() => expect(detailCall).toBe(2))

    fireEvent.click(screen.getAllByRole('button', { name: 'common.refresh' })[0])
    await waitFor(() => expect(detailCall).toBe(3))

    // B resolves first, then older A resolves last -> mounted state MUST keep B and never revert to A.
    await act(async () => {
      detailB.resolve(toPrOverview(makePrDetail(301, { title: 'Race PR', body: 'Fresh body B' })))
    })
    await waitFor(() => expect(screen.getByText('Fresh body B')).toBeTruthy())

    await act(async () => {
      detailA.resolve(toPrOverview(makePrDetail(301, { title: 'Race PR', body: 'Stale body A' })))
    })
    expect(screen.getByText('Fresh body B')).toBeTruthy()
    expect(screen.queryByText('Stale body A')).toBeNull()
  })

  it('renders PR overview independently while timeline and linked sessions are still pending, and loads checks/files lazily', async () => {
    const viewer = { viewerLogin: 'alice', viewerAvatarUrl: null, repositories: ['CherryHQ/cherry-studio'] }
    mockInboxList.mockResolvedValue({
      ...viewer,
      items: [makePrItem(401, { title: 'Progressive PR', author: 'alice' })],
      hasNextPage: false,
      endCursor: null,
      partialFailures: [],
      counts: { authored: 1, review_requested: 0, assigned: 0, mentioned: 0 }
    })
    const pendingTimeline = Promise.withResolvers<AccountPullRequestTimeline>()
    const pendingSessions = Promise.withResolvers<string[]>()
    mockPrOverview.mockResolvedValue(
      toPrOverview(makePrDetail(401, { title: 'Progressive PR', body: 'Overview renders first' }))
    )
    mockPrTimeline.mockImplementation(() => pendingTimeline.promise)
    mockAgentSessions.mockImplementation(() => pendingSessions.promise)

    render(<GitHubPrInboxPage />)

    // Overview renders without waiting for timeline, sessions, checks, or files/diff.
    await waitFor(() => expect(screen.getByText('Overview renders first')).toBeTruthy())
    expect(mockPrChecks).not.toHaveBeenCalled()
    expect(mockPrFiles).not.toHaveBeenCalled()
    expect(mockInboxDiff).not.toHaveBeenCalled()

    await act(async () => {
      pendingSessions.resolve(['sess-1', 'sess-2'])
      pendingTimeline.resolve(toPrTimeline(makePrDetail(401)))
    })
    await waitFor(() => expect(screen.getByTestId('github-pr-agent-session-count').textContent).toBe('2'))
  })

  it('skips issues.comments when commentsCount is 0 and paginates via cursor when more comments exist', async () => {
    const viewer = { viewerLogin: 'alice', viewerAvatarUrl: null, repositories: ['CherryHQ/cherry-studio'] }
    mockIssuesList.mockResolvedValue({
      ...viewer,
      items: [
        { ...makeIssueDetail(501, { title: 'Quiet Issue' }), id: 'I_501', commentsCount: 0 },
        { ...makeIssueDetail(502, { title: 'Long Issue' }), id: 'I_502', commentsCount: 120 }
      ],
      totalCount: 2
    })
    mockIssuesOverview.mockImplementation(async ({ number }) => {
      if (number === 501) {
        return toIssueOverview(makeIssueDetail(501, { title: 'Quiet Issue', body: 'Quiet body', comments: [] }), {
          commentsCount: 0,
          commentsHasNextPage: false,
          commentsEndCursor: null
        })
      }
      return toIssueOverview(
        makeIssueDetail(502, {
          title: 'Long Issue',
          body: 'Long body',
          comments: [
            {
              id: 'c1',
              author: 'alice',
              authorAvatarUrl: null,
              body: 'First inline comment',
              createdAt: '2026-12-01T00:00:00Z'
            }
          ]
        }),
        { commentsCount: 120, commentsHasNextPage: true, commentsEndCursor: 'cursor-1' }
      )
    })
    mockIssuesComments.mockResolvedValueOnce({
      comments: [
        {
          id: 'c2',
          author: 'bob',
          authorAvatarUrl: null,
          body: 'Second page comment',
          createdAt: '2026-12-02T00:00:00Z'
        }
      ],
      totalCount: 120,
      hasNextPage: false,
      endCursor: null
    })

    render(<GitHubIssuesPage />)

    await waitFor(() => expect(screen.getByText('Quiet body')).toBeTruthy())
    expect(mockIssuesComments).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /Long Issue/ }))
    await waitFor(() => expect(screen.getByText('First inline comment')).toBeTruthy())
    expect(mockIssuesComments).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'inbox.load_more' }))
    await waitFor(() => expect(screen.getByText('Second page comment')).toBeTruthy())
    expect(mockIssuesComments).toHaveBeenCalledWith(
      expect.objectContaining({ owner: 'CherryHQ', repo: 'cherry-studio', number: 502, after: 'cursor-1' })
    )
  })

  it('surfaces a scoped error and retry action when Inbox PR timeline loading fails instead of showing an empty conversation', async () => {
    const user = userEvent.setup()
    const pr = makePrDetail(401, {
      title: 'Timeline failure PR',
      body: 'Overview body stays readable',
      comments: [
        {
          id: 'c-401',
          author: 'bob',
          authorAvatarUrl: null,
          body: 'Recovered conversation comment',
          createdAt: '2026-12-03T00:00:00Z'
        }
      ]
    })
    mockInboxList.mockResolvedValue({
      viewerLogin: 'alice',
      viewerAvatarUrl: null,
      repositories: ['CherryHQ/cherry-studio'],
      items: [makePrItem(401, { title: 'Timeline failure PR' })],
      hasNextPage: false,
      endCursor: null,
      counts: { authored: 1, review_requested: 0, assigned: 0, mentioned: 0 }
    })
    mockPrOverview.mockResolvedValue(toPrOverview(pr))
    mockPrTimeline.mockRejectedValueOnce(new Error('Timeline query timed out')).mockResolvedValueOnce(toPrTimeline(pr))

    render(<GitHubPrInboxPage />)
    await screen.findByText('Overview body stays readable')
    await screen.findByText('Timeline query timed out')
    expect(screen.queryByText('pr.overview.no_comments')).toBeNull()

    await user.click(within(screen.getByText('Timeline query timed out').closest('div')!).getByText('common.retry'))
    await screen.findByText('Recovered conversation comment')
    expect(mockPrTimeline).toHaveBeenCalledTimes(2)
  })

  it('renders single hover CI surface, single-rail timeline with commits/reviews/threads, and anchored inline diff threads with dual-button composer', async () => {
    const viewer = { viewerLogin: 'alice', viewerAvatarUrl: null, repositories: ['CherryHQ/cherry-studio'] }
    mockInboxList.mockResolvedValue({
      ...viewer,
      items: [
        makePrItem(601, {
          title: 'Unified Layout PR',
          author: 'alice',
          checksTotal: 2,
          checksPassed: 1,
          checksFailed: 1,
          checksState: 'FAILURE'
        })
      ],
      hasNextPage: false,
      endCursor: null,
      partialFailures: [],
      counts: { authored: 1, review_requested: 0, assigned: 0, mentioned: 0 }
    })
    const pr601 = makePrDetail(601, {
      title: 'Unified Layout PR',
      body: 'Unified description body',
      baseRefOid: OID_1,
      headRefOid: OID_2,
      checksSummary: { state: 'FAILURE', total: 2, passed: 1, failed: 1, pending: 0 },
      checks: [
        {
          id: 'c-fail',
          name: 'lint',
          status: 'COMPLETED',
          conclusion: 'FAILURE',
          normalizedState: 'FAILURE',
          detailsUrl: null,
          runId: '10',
          workflowName: 'CI'
        },
        {
          id: 'c-pass',
          name: 'build',
          status: 'COMPLETED',
          conclusion: 'SUCCESS',
          normalizedState: 'SUCCESS',
          detailsUrl: null,
          runId: '11',
          workflowName: 'CI'
        }
      ],
      commits: [
        {
          oid: OID_2,
          messageHeadline: 'feat: unify detail view',
          committedDate: '2026-12-02T01:00:00Z',
          author: 'alice'
        }
      ],
      reviews: [
        {
          id: 'rev-1',
          author: 'carol',
          authorAvatarUrl: null,
          state: 'APPROVED',
          body: '',
          submittedAt: '2026-12-02T02:00:00Z'
        }
      ],
      comments: [
        {
          id: 'com-1',
          author: 'bob',
          authorAvatarUrl: null,
          body: 'Looks solid overall',
          createdAt: '2026-12-02T03:00:00Z'
        }
      ],
      reviewThreads: [
        {
          id: 'thr-anchored',
          path: 'src/a.ts',
          line: 2,
          side: 'RIGHT',
          isResolved: false,
          isOutdated: false,
          comments: [
            {
              id: 'tc-1',
              author: 'carol',
              authorAvatarUrl: null,
              body: 'Anchored inline note',
              createdAt: '2026-12-02T04:00:00Z'
            }
          ]
        },
        {
          id: 'thr-orphan',
          path: 'src/deleted.ts',
          line: 99,
          side: 'RIGHT',
          isResolved: false,
          isOutdated: true,
          comments: [
            {
              id: 'tc-2',
              author: 'dave',
              authorAvatarUrl: null,
              body: 'Outdated orphan note',
              createdAt: '2026-12-02T05:00:00Z'
            }
          ]
        }
      ]
    })
    mockInboxDetail.mockResolvedValue(pr601)
    mockInboxDiff.mockResolvedValue({
      diff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n a\n+b',
      truncated: false,
      commitOid: OID_2
    })

    render(<GitHubPrInboxPage />)

    await waitFor(() => expect(screen.getByText('Unified description body')).toBeTruthy())

    // AC6: No standalone Checks tab or duplicate CI pill; single hover row on Status Decision Card.
    expect(screen.queryByText('pr.tabs.checks')).toBeNull()
    expect(screen.queryByTestId('github-pr-checks-pill')).toBeNull()
    expect(screen.queryByTestId('github-pr-checks-section')).toBeNull()
    expect(screen.getByTestId('github-pr-checks-hover-row')).toBeTruthy()
    expect(screen.getByTestId('github-pr-checks-progress')).toBeTruthy()
    expect(mockPrChecks).not.toHaveBeenCalled()

    // Hovering/clicking the CI row lazily fetches pr.checks and reveals details.
    fireEvent.click(screen.getByTestId('github-pr-checks-hover-row'))
    await waitFor(() => expect(mockPrChecks).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('lint')).toBeTruthy())

    // AC7: Single vertical timeline merges commit, body-less approval review, comment, and clickable thread jump.
    const timeline = screen.getByTestId('github-pr-timeline')
    expect(within(timeline).getByText('feat: unify detail view')).toBeTruthy()
    expect(within(timeline).getByText('pr.review.state.approved')).toBeTruthy()
    expect(within(timeline).getByText('Looks solid overall')).toBeTruthy()

    // Clicking review thread jump switches to Code tab and renders anchored thread inline + orphan in banner (AC8).
    fireEvent.click(within(timeline).getAllByTestId('timeline-thread-jump')[0])
    await waitFor(() => expect(screen.getByTestId('github-pr-code-tab')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('diff-view-src/a.ts')).toBeTruthy())
    expect(within(screen.getByTestId('diff-view-src/a.ts')).getByText('Anchored inline note')).toBeTruthy()
    expect(screen.getByTestId('github-pr-orphan-threads')).toBeTruthy()

    // AC9: Clicking gutter opens dual-button inline comment box (Send to input + Send to GitHub).
    fireEvent.click(screen.getByTestId('gutter-src/a.ts'))
    expect(screen.getByTestId('github-code-send-to-input')).toBeTruthy()
    expect(screen.getByTestId('github-code-send-to-github')).toBeTruthy()
    fireEvent.change(screen.getByPlaceholderText('pr.code.draft_comment_placeholder'), {
      target: { value: 'Direct GitHub inline comment' }
    })
    fireEvent.click(screen.getByTestId('github-code-send-to-github'))
    await waitFor(() =>
      expect(mockInboxReview).toHaveBeenCalledWith(
        expect.objectContaining({
          number: 601,
          event: 'COMMENT',
          comments: [expect.objectContaining({ path: 'src/a.ts', line: 2, body: 'Direct GitHub inline comment' })]
        })
      )
    )
  })
})
