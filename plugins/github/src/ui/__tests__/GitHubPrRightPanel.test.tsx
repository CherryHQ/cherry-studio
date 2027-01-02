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

import type * as CherryUI from '@cherrystudio/ui'

import type {
  AccountPullRequestChecks,
  AccountPullRequestDetail,
  AccountPullRequestFiles,
  AccountPullRequestOverview,
  AccountPullRequestTimeline,
  PrMergeMethod
} from '../../server/rpcContract'
import { GitHubPrRightPanel } from '../GitHubPrRightPanel'
import { reviewDraftStore } from '../prReviewDraftStore'
import { makePrDetail, reviewModel, toPrChecks, toPrFiles, toPrOverview, toPrTimeline } from './reviewModel'

const mockMerge = vi.fn()
const mockNotify = vi.fn()
const mockPropose = vi.fn(async () => ({ status: 'done' }))
const refresh = vi.fn(async () => {})
const pageInvalidationListeners = new Set<() => void>()
const mockRpcClient = {
  inbox: {
    review: vi.fn(),
    comment: vi.fn(),
    merge: mockMerge,
    replyThread: vi.fn(),
    resolveThread: vi.fn(),
    editComment: vi.fn(),
    react: vi.fn(),
    setFileViewed: vi.fn(),
    diff: vi.fn()
  },
  list: { release: vi.fn(async () => null) },
  pr: {
    overview: vi.fn(),
    timeline: vi.fn(),
    checks: vi.fn(),
    files: vi.fn(),
    artifacts: vi.fn(),
    artifactCredential: vi.fn(),
    checkLog: vi.fn()
  },
  agent: { autofix: vi.fn(), address: vi.fn() }
}
vi.mock('../pageApi', () => ({
  usePageInvalidation: (reload: () => void) => {
    pageInvalidationListeners.add(reload)
    return reload
  },
  useWindow: () => ({ notify: mockNotify, openExternalUrl: vi.fn() }),
  useGitHubPage: () => ({ dark: false, previewLimit: 8192, propose: mockPropose }),
  useGitHubClient: () => mockRpcClient,
  usePluginTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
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
  }) => {
    const path = patch.split('+++ b/')[1]?.split('\n')[0] ?? 'file'
    return (
      <div data-testid={`diff-view-${path}`}>
        {onGutterAction && (
          <button
            type="button"
            data-testid={`gutter-${path}`}
            onClick={() => onGutterAction({ start: 1, side: 'additions', end: 1 })}>
            Add comment
          </button>
        )}
        {(lineAnnotations ?? []).map((ann, idx) => (
          <div key={idx}>{renderAnnotation?.(ann)}</div>
        ))}
      </div>
    )
  }
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const { Avatar, AvatarFallback, AvatarImage, Composer, ComposerFooter, ComposerInput, ComposerSubmit } =
    await importOriginal<typeof CherryUI>()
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
  const DropdownMenuCheckboxItem = ({
    children,
    checked,
    onCheckedChange
  }: {
    children?: ReactNode
    checked?: boolean
    onCheckedChange?: (checked: boolean) => void
  }) => (
    <button type="button" onClick={() => onCheckedChange?.(!checked)}>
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
  const ResizableHandle = () => <div />
  const ResizablePanel = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const ResizablePanelGroup = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const ScrollArea = ({ children }: { children?: ReactNode }) => <div>{children}</div>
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
    Avatar,
    AvatarFallback,
    AvatarImage,
    Badge,
    Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
    Skeleton: () => <div />,
    Markdown: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    Button,
    Checkbox,
    Composer,
    ComposerFooter,
    ComposerInput,
    ComposerSubmit,
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
    Input,
    Label,
    Popover,
    PopoverContent,
    PopoverTrigger,
    ResizableHandle,
    ResizablePanel,
    ResizablePanelGroup,
    ScrollArea,
    Separator,
    Tabs,
    TabsContent,
    TabsList,
    TabsTrigger,
    Textarea
  }
})

function panel(detail: Partial<AccountPullRequestDetail> = {}, method: PrMergeMethod = 'squash') {
  return <GitHubPrRightPanel model={reviewModel(detail, method)} loadData={refresh} loading={false} />
}

describe('GitHubPrRightPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reviewDraftStore.clearAll()
    pageInvalidationListeners.clear()
    mockPropose.mockReset().mockResolvedValue({ status: 'done' })
    mockRpcClient.pr.artifacts.mockReset()
    mockRpcClient.pr.artifactCredential.mockReset().mockResolvedValue('alice-credential')
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    )
    mockMerge.mockReset()
    mockNotify.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    cleanup()
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('updates the visible review state when the same pull request enters and leaves the merge queue', () => {
    const view = render(panel({ mergeStateStatus: 'BLOCKED' }))
    expect(screen.getByText('inbox.state_filter.OPEN')).not.toBeNull()
    view.rerender(panel({ isInMergeQueue: true }))
    expect(screen.getByText('pr.state.queued')).not.toBeNull()
    view.rerender(panel({ mergeable: 'CONFLICTING' }))
    expect(screen.getByText('pr.primary.conflicts')).not.toBeNull()
    view.rerender(panel({ isDraft: true, state: 'CLOSED' }))
    expect(screen.getAllByText('pr.state.closed').length).toBeGreaterThan(0)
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

    async function openArtifacts(detail: Partial<AccountPullRequestDetail> = {}) {
      const view = render(panel({ ...target, ...detail }))
      const tab = await screen.findByText('pr.tabs.artifacts')
      await act(async () => {
        fireEvent.click(tab)
      })
      return view
    }
    it('retires the previous account report when the model switches viewer', async () => {
      artifacts.mockResolvedValueOnce({ reports: [old] }).mockResolvedValue({ reports: [] })
      const view = await openArtifacts()
      await screen.findByText(old.body)
      mockRpcClient.pr.artifactCredential.mockResolvedValue('bob')
      view.rerender(panel({ ...target, viewerLogin: 'bob' }))
      expect(screen.queryByText(old.body)).toBeNull()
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
      const next = Promise.withResolvers<{ reports: (typeof current)[] }>()
      artifacts.mockResolvedValueOnce({ reports: [old] }).mockReturnValueOnce(next.promise)
      const panel = (mode: 'visible' | 'hidden') => (
        <Activity mode={mode}>
          <GitHubPrRightPanel model={reviewModel(target)} loading={false} loadData={refresh} />
        </Activity>
      )
      const { rerender } = render(panel('visible'))
      fireEvent.click(await screen.findByText('pr.tabs.artifacts'))
      await screen.findByText(old.body)
      rerender(panel('hidden'))
      mockRpcClient.pr.artifactCredential.mockResolvedValue('renewed-credential')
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
      expect(screen.getByText(old.body)).toBeTruthy()
      expect(screen.getByText(old.name)).toBeTruthy()
    })

    it('withholds reports until re-verified on tab return, ignores passive invalidations, and refreshes or retires on outage or credential failure', async () => {
      artifacts
        .mockResolvedValueOnce({ reports: [old] })
        .mockResolvedValueOnce({ reports: [old] })
        .mockRejectedValueOnce(new Error('Offline'))
        .mockResolvedValueOnce({ reports: [current] })
      await openArtifacts()
      await screen.findByText(old.body)

      // Returning to Artifacts withholds the snapshot while credential verification is pending, then rebinds.
      fireEvent.click(screen.getByText('pr.tabs.overview'))
      const pendingReverify = Promise.withResolvers<string>()
      mockRpcClient.pr.artifactCredential.mockReturnValueOnce(pendingReverify.promise)
      fireEvent.click(screen.getByText('pr.tabs.artifacts'))
      expect(screen.queryByText(old.body)).toBeNull()
      expect(screen.getByText('common.loading')).toBeTruthy()
      await act(async () => pendingReverify.resolve('alice-credential'))
      await screen.findByText(old.body)
      await waitFor(() => expect(artifacts).toHaveBeenCalledTimes(2))

      // Passive 60s heartbeat or unrelated PR mutations must not clear or refetch a fresh artifact list.
      await act(async () => {
        for (const listener of pageInvalidationListeners) listener()
      })
      expect(screen.getByText(old.body)).toBeTruthy()
      expect(artifacts).toHaveBeenCalledTimes(2)

      // Explicit refresh checks immediately and keeps the last report and SHA visible during an outage.
      fireEvent.click(screen.getByRole('button', { name: 'pr.artifacts.refresh' }))
      await screen.findByText('pr.artifacts.error')
      expect(screen.getByText(old.body)).toBeTruthy()
      expect(screen.getByTitle(target.headRefOid)).toBeTruthy()
      expect(artifacts).toHaveBeenCalledTimes(3)

      fireEvent.click(screen.getByText('common.retry'))
      await screen.findByText(current.body)

      // Any credential-probe failure (even without a typed error code) withholds cached reports.
      fireEvent.click(screen.getByText('pr.tabs.overview'))
      mockRpcClient.pr.artifactCredential.mockRejectedValueOnce(new Error('IPC transport failure'))
      fireEvent.click(screen.getByText('pr.tabs.artifacts'))
      await screen.findByText('pr.artifacts.error')
      expect(screen.queryByText(current.body)).toBeNull()

      // An external credential switch withholds the previous account's report immediately before and after probing.
      fireEvent.click(screen.getByText('pr.tabs.overview'))
      mockRpcClient.pr.artifactCredential.mockResolvedValue('bob-credential')
      artifacts.mockRejectedValueOnce(new Error('Repository access denied'))
      fireEvent.click(screen.getByText('pr.tabs.artifacts'))
      expect(screen.queryByText(current.body)).toBeNull()
      await screen.findByText('pr.artifacts.error')
      expect(screen.queryByText(current.body)).toBeNull()
      expect(artifacts.mock.lastCall?.[0]).toMatchObject({ credential: 'bob-credential' })
    })

    it('bypasses the UI freshness shortcut when headRefOid is missing', async () => {
      artifacts.mockResolvedValueOnce({ reports: [old] }).mockResolvedValueOnce({ reports: [current] })
      await openArtifacts({ headRefOid: undefined })
      await screen.findByText(old.body)

      await act(async () => {
        for (const listener of pageInvalidationListeners) listener()
      })
      await screen.findByText(current.body)
      expect(artifacts).toHaveBeenCalledTimes(2)
    })

    it('keeps source open for the same SHA and labels older reports after a push', async () => {
      artifacts.mockResolvedValue({ reports: [current] })
      const view = await openArtifacts()
      fireEvent.click(await screen.findByText('pr.artifacts.source'))
      expect(artifacts.mock.calls[0][0]).toEqual({ ...target, credential: 'alice-credential' })
      view.rerender(panel({ ...target, viewerLogin: 'alice', title: 'Updated title' }))
      expect(screen.getByText('Updated title')).toBeTruthy()
      expect(screen.getByText('pr.artifacts.preview')).toBeTruthy()
      expect(artifacts).toHaveBeenCalledTimes(1)

      const next = { ...target, headRefOid: 'b'.repeat(40) }
      view.rerender(panel({ ...next, viewerLogin: 'alice' }))
      const status = await screen.findByText('pr.artifacts.no_current')
      expect(within(status).getByTitle(next.headRefOid).textContent).toBe('bbbbbbb')
      expect(artifacts.mock.lastCall?.[0]).toEqual({ ...next, credential: 'alice-credential' })
      const previous = screen.getByRole('button', { name: /current.*pr.artifacts.other_commit.*aaaaaaa/ })
      fireEvent.click(previous)
      expect(screen.queryByText(current.body)).toBeNull()
      fireEvent.click(previous)
      expect(screen.getByText(current.body)).toBeTruthy()

      view.rerender(panel({ ...target, host: 'github.example.org' }))
      await waitFor(() => expect(screen.queryByText('pr.tabs.artifacts')).toBeNull())
    })
  })

  it('orders default merge method first, disables unsupported methods, reports queued merge, sends the reviewed head, and reloads once per merge', async () => {
    mockMerge.mockResolvedValueOnce({ ok: true, status: 'queued' })

    render(panel({ allowedMergeMethods: ['squash', 'rebase'] }, 'rebase'))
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
        host: 'github.com',
        owner: 'CherryHQ',
        repo: 'cherry-studio',
        headRefName: 'feat/ui',
        headRefOid: 'a'.repeat(40),
        number: 50,
        method: 'rebase',
        deleteBranch: true
      })
    )
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'info',
        title: expect.stringContaining('toast.pr_merge_queued')
      })
    )
    expect(refresh).toHaveBeenCalledExactlyOnceWith()
  })

  it('lets an admin choose an allowed merge method for a blocked force merge after confirmation', async () => {
    mockMerge.mockResolvedValueOnce({ ok: true, status: 'merged' })

    render(panel({ mergeStateStatus: 'BLOCKED', viewerIsAdmin: true, allowedMergeMethods: ['squash', 'rebase'] }))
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
        host: 'github.com',
        owner: 'CherryHQ',
        repo: 'cherry-studio',
        headRefName: 'feat/ui',
        headRefOid: 'a'.repeat(40),
        number: 50,
        method: 'rebase',
        deleteBranch: true,
        bypassBranchProtection: true
      })
    )
  })

  it('disables merge methods the repository does not allow during admin force merge', async () => {
    render(panel({ mergeStateStatus: 'BLOCKED', viewerIsAdmin: true, allowedMergeMethods: ['merge'] }, 'squash'))
    await waitFor(() => expect(screen.getByText('#50')).toBeTruthy())

    expect(screen.getByRole<HTMLButtonElement>('button', { name: /pr\.merge\.squash/ }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /pr\.merge\.rebase/ }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /pr\.merge\.merge/ }).disabled).toBe(false)
  })

  it('keeps a blocked merge disabled for non-admins', async () => {
    render(
      panel({ mergeStateStatus: 'BLOCKED', viewerIsAdmin: false, allowedMergeMethods: ['squash', 'rebase'] }, 'rebase')
    )
    await waitFor(() => expect(screen.getByText('#50')).toBeTruthy())

    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'pr.merge.button' }).disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'pr.merge.force_button' })).toBeNull()
  })

  it('keeps a newer comment when the previous post succeeds', async () => {
    const pending = Promise.withResolvers<{ ok: boolean }>()
    mockRpcClient.inbox.comment.mockReturnValueOnce(pending.promise)
    render(panel({}, 'squash'))

    const box = await screen.findByPlaceholderText('pr.overview.add_comment_placeholder')
    fireEvent.change(box, { target: { value: 'First comment' } })
    fireEvent.click(screen.getByRole('button', { name: 'pr.overview.post_comment' }))
    expect(mockRpcClient.inbox.comment).toHaveBeenCalledWith(expect.objectContaining({ body: 'First comment' }))
    fireEvent.change(box, { target: { value: 'Follow-up' } })
    await act(async () => pending.resolve({ ok: true }))
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder').value).toBe(
      'Follow-up'
    )
  })

  it('does not offer admin bypass for a blocked draft PR', async () => {
    render(
      panel(
        { isDraft: true, mergeStateStatus: 'BLOCKED', viewerIsAdmin: true, allowedMergeMethods: ['squash'] },
        'squash'
      )
    )
    await waitFor(() => expect(screen.getByText('#50')).toBeTruthy())

    expect(screen.queryByRole('button', { name: 'pr.merge.force_button' })).toBeNull()
  })

  it('reports cleanupWarning when PR merge succeeds with local branch cleanup failure', async () => {
    mockMerge.mockResolvedValueOnce({ ok: true, status: 'merged', cleanupWarning: 'unmerged local branch' })

    render(panel({ allowedMergeMethods: ['squash', 'rebase'] }, 'rebase'))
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

  it('isolates drafts and merge confirmation by target and revision', () => {
    const view = render(panel())
    const draft = () => screen.getByPlaceholderText<HTMLTextAreaElement>('pr.overview.add_comment_placeholder')
    const review = () => screen.getByPlaceholderText<HTMLTextAreaElement>('pr.review.placeholder')
    fireEvent.change(draft(), { target: { value: 'local comment' } })
    fireEvent.change(review(), { target: { value: 'local review' } })
    fireEvent.click(screen.getByRole('button', { name: /pr\.merge\.squash/ }))
    expect(screen.getByTestId('mock-dialog')).toBeTruthy()
    view.rerender(panel({ headRefOid: 'd'.repeat(40) }))
    expect(screen.queryByTestId('mock-dialog')).toBeNull()
    view.rerender(panel({ host: 'enterprise.example' }))
    expect(draft().value).toBe('')
    expect(review().value).toBe('')
    view.rerender(panel())
    expect(draft().value).toBe('local comment')
    expect(review().value).toBe('local review')
    expect(screen.queryByTestId('mock-dialog')).toBeNull()
  })

  it('renders instant seed header in shell mode, loads overview and timeline in parallel, and defers checks and diff until opened', async () => {
    const overviewDef = Promise.withResolvers<AccountPullRequestOverview>()
    const timelineDef = Promise.withResolvers<AccountPullRequestTimeline>()
    const checksDef = Promise.withResolvers<AccountPullRequestChecks>()
    const filesDef = Promise.withResolvers<AccountPullRequestFiles>()
    const diffDef = Promise.withResolvers<{ diff: string; truncated: boolean; commitOid?: string }>()

    mockRpcClient.pr.overview.mockReturnValueOnce(overviewDef.promise)
    mockRpcClient.pr.timeline.mockReturnValueOnce(timelineDef.promise)
    mockRpcClient.pr.checks.mockReturnValueOnce(checksDef.promise)
    mockRpcClient.pr.files.mockReturnValueOnce(filesDef.promise)
    mockRpcClient.inbox.diff.mockReturnValueOnce(diffDef.promise)

    const shellModel = {
      host: 'github.com',
      owner: 'CherryHQ',
      repo: 'cherry-studio',
      number: 77,
      seed: {
        title: 'Seeded PR title',
        state: 'OPEN' as const,
        isDraft: false,
        author: 'alice',
        headRefName: 'feat/progressive',
        baseRefName: 'main',
        additions: 12,
        deletions: 3,
        changedFiles: 2
      }
    }

    render(<GitHubPrRightPanel model={shellModel} loadData={refresh} loading={false} />)

    // Hero header from seed is visible immediately before any slice resolves.
    expect(screen.getByText('Seeded PR title')).toBeTruthy()
    expect(screen.getByText('#77')).toBeTruthy()
    expect(mockRpcClient.pr.overview).toHaveBeenCalledTimes(1)
    expect(mockRpcClient.pr.timeline).toHaveBeenCalledTimes(1)
    expect(mockRpcClient.pr.checks).not.toHaveBeenCalled()
    expect(mockRpcClient.pr.files).not.toHaveBeenCalled()
    expect(mockRpcClient.inbox.diff).not.toHaveBeenCalled()

    const full = makePrDetail(77, {
      host: 'github.com',
      title: 'Authoritative PR title',
      body: 'Body ready before timeline',
      baseRefOid: 'b'.repeat(40),
      headRefOid: 'a'.repeat(40),
      comments: [
        {
          id: 'c1',
          author: 'bob',
          authorAvatarUrl: null,
          body: 'Late timeline comment',
          createdAt: '2026-12-03T00:00:00Z'
        }
      ]
    })

    // Overview resolves while timeline is still pending -> body renders immediately.
    await act(async () => {
      overviewDef.resolve(toPrOverview(full))
    })
    await waitFor(() => expect(screen.getByText('Body ready before timeline')).toBeTruthy())
    expect(screen.queryByText('Late timeline comment')).toBeNull()

    await act(async () => {
      timelineDef.resolve(toPrTimeline(full))
    })
    await waitFor(() => expect(screen.getByText('Late timeline comment')).toBeTruthy())

    // AC6: No standalone Checks tab; hovering/clicking the status card CI row lazily fetches pr.checks.
    expect(screen.queryByText('pr.tabs.checks')).toBeNull()
    fireEvent.click(screen.getByTestId('github-pr-checks-hover-row'))
    expect(mockRpcClient.pr.checks).toHaveBeenCalledTimes(1)
    await act(async () => {
      checksDef.resolve(toPrChecks(full))
    })
    await waitFor(() => expect(screen.getByText('ci')).toBeTruthy())

    // Opening code tab lazily fetches inbox.diff + pr.files and renders host-aligned PatchDiff.
    fireEvent.click(screen.getByText('inbox.tabs.code'))
    expect(mockRpcClient.inbox.diff).toHaveBeenCalledTimes(1)
    expect(mockRpcClient.pr.files).toHaveBeenCalledTimes(1)
    await act(async () => {
      diffDef.resolve({
        diff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new',
        truncated: false,
        commitOid: 'a'.repeat(40)
      })
      filesDef.resolve(toPrFiles(full))
    })
    await waitFor(() => expect(screen.getByTestId('diff-view-src/a.ts')).toBeTruthy())

    // AC9: Clicking gutter opens dual-button inline box; Send to input calls propose with range + optional comment.
    fireEvent.click(screen.getByTestId('gutter-src/a.ts'))
    fireEvent.change(screen.getByPlaceholderText('pr.code.draft_comment_placeholder'), {
      target: { value: 'Please double-check this line' }
    })
    fireEvent.click(screen.getByTestId('github-code-send-to-input'))
    await waitFor(() =>
      expect(mockPropose).toHaveBeenCalledWith({
        file: 0,
        side: 'right',
        start: 1,
        end: 1,
        comment: 'Please double-check this line'
      })
    )
  })

  it('does not retry failed lazy checks or diff slices in a loop and reloads overview when files revision mismatches', async () => {
    const baseOid = 'b'.repeat(40)
    const headA = 'a'.repeat(40)
    const headB = 'c'.repeat(40)
    const fullA = makePrDetail(88, { host: 'github.com', baseRefOid: baseOid, headRefOid: headA })
    const fullB = makePrDetail(88, { host: 'github.com', baseRefOid: baseOid, headRefOid: headB })

    mockRpcClient.pr.overview.mockResolvedValueOnce(toPrOverview(fullA)).mockResolvedValueOnce(toPrOverview(fullB))
    mockRpcClient.pr.timeline.mockResolvedValueOnce(toPrTimeline(fullA))
    mockRpcClient.pr.checks.mockRejectedValueOnce(new Error('Checks API offline'))
    mockRpcClient.inbox.diff
      .mockRejectedValueOnce(new Error('Diff API offline'))
      .mockResolvedValueOnce({
        diff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new',
        truncated: false,
        commitOid: headA
      })
      .mockResolvedValueOnce({
        diff: 'diff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-old\n+new',
        truncated: false,
        commitOid: headB
      })
    mockRpcClient.pr.files
      .mockRejectedValueOnce(new Error('Files API offline'))
      .mockResolvedValueOnce(toPrFiles(fullB))
      .mockResolvedValueOnce(toPrFiles(fullB))

    render(
      <GitHubPrRightPanel
        model={{ host: 'github.com', owner: 'CherryHQ', repo: 'cherry-studio', number: 88 }}
        loadData={refresh}
        loading={false}
      />
    )
    await waitFor(() => expect(screen.getByText(fullA.title)).toBeTruthy())

    // F3: Failed hover CI popover attempts once and shows scoped error without looping.
    fireEvent.click(screen.getByTestId('github-pr-checks-hover-row'))
    await screen.findByText('Checks API offline')
    await new Promise((r) => setTimeout(r, 40))
    expect(mockRpcClient.pr.checks).toHaveBeenCalledTimes(1)

    // F3: Failed diff tab attempts once and renders scoped Retry without looping.
    fireEvent.click(screen.getByText('inbox.tabs.code'))
    await screen.findByText('Diff API offline')
    await new Promise((r) => setTimeout(r, 40))
    expect(mockRpcClient.inbox.diff).toHaveBeenCalledTimes(1)
    expect(mockRpcClient.pr.files).toHaveBeenCalledTimes(1)

    // F2: Explicit Retry sees mismatched files revision (headB vs headA), discards stale diff, and reloads overview+diff for headB.
    fireEvent.click(within(screen.getByText('Diff API offline').closest('div')!).getByText('common.retry'))
    await waitFor(() => expect(mockRpcClient.pr.overview).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByTestId('diff-view-src/b.ts')).toBeTruthy())
    expect(mockRpcClient.inbox.diff).toHaveBeenLastCalledWith(
      expect.objectContaining({ baseRefOid: baseOid, headRefOid: headB })
    )
  })
})
