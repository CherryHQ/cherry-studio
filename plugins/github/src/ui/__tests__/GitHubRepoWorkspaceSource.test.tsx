// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { AgentWorkspaceSourceDraft } from '@cherrystudio/plugin-sdk/ui/agent'

import { GITHUB_CLONE_PROGRESS_EVENT, type GitHubCloneProgressPayload } from '../../events'
import type { AccountRepoItem } from '../../server/rpcContract'
import { GitHubRepoWorkspaceSource } from '../GitHubRepoWorkspaceSource'

const mockAuthStatus = vi.fn()
const mockReposList = vi.fn()
const mockReposPreflightClone = vi.fn()
const mockReposClone = vi.fn()
const mockWorkspaceList = vi.fn()
const mockUnsubscribe = vi.fn()
const eventListeners = new Map<string, Set<(payload: unknown) => void>>()

const mockRpcClient = {
  auth: {
    status: (...args: unknown[]) => mockAuthStatus(...args)
  },
  repos: {
    list: (...args: unknown[]) => mockReposList(...args),
    preflightClone: (...args: unknown[]) => mockReposPreflightClone(...args),
    clone: (...args: unknown[]) => mockReposClone(...args)
  }
}

vi.mock('@cherrystudio/plugin-sdk/ui', () => ({
  usePluginRpcClient: () => mockRpcClient,
  usePluginEventSubscriber: () => (event: string, handler: (payload: unknown) => void) => {
    const bucket = eventListeners.get(event) ?? new Set()
    bucket.add(handler)
    eventListeners.set(event, bucket)
    return () => {
      bucket.delete(handler)
      mockUnsubscribe(event)
    }
  },
  usePluginTranslation: () => ({ t: (key: string) => key }),
  useWorkspace: () => ({
    list: () => mockWorkspaceList()
  })
}))

vi.mock('@cherrystudio/ui', () => ({
  Badge: ({ children, className }: { children?: ReactNode; className?: string; variant?: string }) => (
    <span className={className}>{children}</span>
  ),
  Button: ({
    children,
    type = 'button',
    loading,
    disabled,
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & { size?: string; variant?: string; loading?: boolean }) => (
    <button type={type} disabled={disabled || loading} {...props}>
      {children}
    </button>
  ),
  Input: (props: InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  ScrollArea: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  )
}))

const REPO_ITEMS: readonly AccountRepoItem[] = [
  {
    owner: 'CherryHQ',
    repo: 'cherry-studio',
    nameWithOwner: 'CherryHQ/cherry-studio',
    description: 'Desktop AI client',
    isPrivate: false,
    isArchived: false,
    defaultBranch: 'main',
    pushedAt: '2026-12-10T00:00:00Z',
    url: 'https://github.com/CherryHQ/cherry-studio',
    localPath: '/Users/jd/.cherrystudio/repos/CherryHQ/cherry-studio',
    isCloned: true
  },
  {
    owner: 'octocat',
    repo: 'secret-notes',
    nameWithOwner: 'octocat/secret-notes',
    ownerAvatarUrl: 'https://avatars.githubusercontent.com/u/583231?s=64',
    description: 'Private research repo',
    isPrivate: true,
    isArchived: true,
    defaultBranch: 'develop',
    pushedAt: '2026-12-09T00:00:00Z',
    url: 'https://github.com/octocat/secret-notes',
    localPath: '/Users/jd/.cherrystudio/repos/octocat/secret-notes',
    isCloned: false
  }
]

describe('GitHubRepoWorkspaceSource', () => {
  beforeEach(() => {
    eventListeners.clear()
    mockAuthStatus.mockResolvedValue({
      installed: true,
      authenticated: true,
      host: 'github.com',
      username: 'octocat'
    })
    mockReposList.mockResolvedValue({
      viewerLogin: 'octocat',
      host: 'github.com',
      reposRoot: '/Users/jd/.cherrystudio/repos',
      items: REPO_ITEMS
    })
    mockWorkspaceList.mockResolvedValue([
      {
        id: 'ws-1',
        name: 'cherry-studio',
        path: '/Users/jd/.cherrystudio/repos/CherryHQ/cherry-studio'
      }
    ])
    mockReposPreflightClone.mockResolvedValue({
      status: 'clone',
      targetPath: '/Users/jd/.cherrystudio/repos/octocat/secret-notes'
    })
    mockReposClone.mockResolvedValue({
      path: '/Users/jd/.cherrystudio/repos/octocat/secret-notes',
      reused: false
    })
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('guides the user when gh CLI is missing or unauthenticated via repos.list and reloads on recheck without calling auth.status', async () => {
    mockReposList
      .mockRejectedValueOnce(new PluginError('GH_NOT_INSTALLED', 'gh not installed'))
      .mockRejectedValueOnce(new PluginError('GH_UNAUTHENTICATED', 'not logged in'))
      .mockResolvedValueOnce({
        viewerLogin: 'octocat',
        host: 'github.com',
        reposRoot: '/Users/jd/.cherrystudio/repos',
        items: REPO_ITEMS
      })

    render(<GitHubRepoWorkspaceSource disabled={false} onDraftChange={() => {}} />)

    expect(await screen.findByText('setup.install_title')).toBeTruthy()
    expect(mockAuthStatus).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'common.recheck' }))

    expect(await screen.findByText('setup.login_title')).toBeTruthy()
    expect(mockAuthStatus).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'common.recheck' }))

    expect(await screen.findByRole('option', { name: /CherryHQ\/cherry-studio/ })).toBeTruthy()
    expect(mockAuthStatus).not.toHaveBeenCalled()
    expect(mockReposList).toHaveBeenLastCalledWith({ limit: 50, force: true }, { signal: expect.any(AbortSignal) })
  })

  it('renders repo status badges, filters the list, refreshes with force, and clones the selected repo', async () => {
    const draftRef: { current: AgentWorkspaceSourceDraft | null } = { current: null }
    mockReposList.mockResolvedValueOnce({
      viewerLogin: 'octocat',
      host: 'github.com',
      reposRoot: '/Users/jd/.cherrystudio/repos',
      items: [
        ...REPO_ITEMS,
        {
          owner: 'octocat',
          repo: 'cloned-unadded',
          nameWithOwner: 'octocat/cloned-unadded',
          description: 'Already cloned locally',
          isPrivate: false,
          isArchived: false,
          defaultBranch: 'main',
          pushedAt: null,
          url: 'https://github.com/octocat/cloned-unadded',
          localPath: '/Users/jd/.cherrystudio/repos/octocat/cloned-unadded',
          isCloned: true
        }
      ]
    })

    render(
      <GitHubRepoWorkspaceSource
        disabled={false}
        onDraftChange={(draft) => {
          draftRef.current = draft
        }}
      />
    )

    await screen.findByRole('option', { name: /CherryHQ\/cherry-studio/ })
    expect(draftRef.current?.canSubmit).toBe(false)
    expect(screen.getByText('workspace.source.github_repo.added')).toBeTruthy()
    expect(screen.getByText('workspace.source.github_repo.cloned')).toBeTruthy()
    expect(screen.getByText('workspace.source.github_repo.private')).toBeTruthy()
    expect(screen.getByText('workspace.source.github_repo.archived')).toBeTruthy()

    const searchInput = screen.getByPlaceholderText('workspace.source.github_repo.search_placeholder')
    fireEvent.change(searchInput, { target: { value: 'does-not-exist' } })
    expect(screen.getByText('workspace.source.github_repo.empty_search')).toBeTruthy()

    fireEvent.change(searchInput, { target: { value: 'secret' } })
    expect(screen.queryByRole('option', { name: /CherryHQ\/cherry-studio/ })).toBeNull()
    const targetOption = screen.getByRole('option', { name: /octocat\/secret-notes/ })
    fireEvent.click(targetOption)

    expect(draftRef.current).toMatchObject({
      canSubmit: true,
      suggestedName: 'secret-notes',
      suggestedIcon: 'url:https://avatars.githubusercontent.com/u/583231?s=64',
      targetPathPreview: '/Users/jd/.cherrystudio/repos/octocat/secret-notes'
    })

    const controller = new AbortController()
    const prepared = await draftRef.current!.prepare(controller.signal)
    expect(mockReposClone).toHaveBeenCalledWith(
      { owner: 'octocat', repo: 'secret-notes' },
      { signal: controller.signal }
    )
    expect(prepared).toEqual({
      path: '/Users/jd/.cherrystudio/repos/octocat/secret-notes',
      suggestedName: 'secret-notes',
      suggestedIcon: 'url:https://avatars.githubusercontent.com/u/583231?s=64'
    })

    // Switching back to a repo without ownerAvatarUrl clears suggestedIcon.
    fireEvent.change(searchInput, { target: { value: '' } })
    fireEvent.click(screen.getByRole('option', { name: /CherryHQ\/cherry-studio/ }))
    expect(draftRef.current?.suggestedIcon).toBeUndefined()

    fireEvent.click(screen.getByRole('button', { name: 'common.refresh' }))
    await waitFor(() =>
      expect(mockReposList).toHaveBeenLastCalledWith({ limit: 50, force: true }, { signal: expect.any(AbortSignal) })
    )
  })

  it('renders stale persisted items immediately while revalidating in background and handles transient vs auth errors', async () => {
    const draftRef: { current: AgentWorkspaceSourceDraft | null } = { current: null }
    let resolveBg!: (value: {
      viewerLogin: string
      host: string
      reposRoot: string
      items: readonly AccountRepoItem[]
      hasMore?: boolean
      endCursor?: string | null
    }) => void
    mockReposList
      .mockResolvedValueOnce({
        viewerLogin: 'octocat',
        host: 'github.com',
        reposRoot: '/Users/jd/.cherrystudio/repos',
        items: [REPO_ITEMS[0]],
        hasMore: true,
        endCursor: 'cursor-1',
        stale: true
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveBg = resolve
          })
      )

    render(
      <GitHubRepoWorkspaceSource
        disabled={false}
        onDraftChange={(draft) => {
          draftRef.current = draft
        }}
      />
    )

    // Stale cache renders immediately and kicks off background force: true revalidation.
    const cachedOption = await screen.findByRole('option', { name: /CherryHQ\/cherry-studio/ })
    expect(screen.queryByText('common.loading')).toBeNull()
    await waitFor(() => expect(resolveBg).toBeDefined())
    expect(mockReposList).toHaveBeenNthCalledWith(1, { limit: 50, force: false }, { signal: expect.any(AbortSignal) })
    expect(mockReposList).toHaveBeenNthCalledWith(2, { limit: 50, force: true }, { signal: expect.any(AbortSignal) })

    // Selecting from the stale cache works immediately while background refresh runs.
    fireEvent.click(cachedOption)
    expect(draftRef.current?.canSubmit).toBe(true)

    resolveBg({
      viewerLogin: 'octocat',
      host: 'github.com',
      reposRoot: '/Users/jd/.cherrystudio/repos',
      items: REPO_ITEMS,
      hasMore: false,
      endCursor: null
    })
    expect(await screen.findByRole('option', { name: /octocat\/secret-notes/ })).toBeTruthy()
    expect(draftRef.current?.canSubmit).toBe(true)

    // Transient background SWR failure keeps cached items visible and selectable.
    cleanup()
    vi.clearAllMocks()
    let rejectTransient!: (err: Error) => void
    mockReposList
      .mockResolvedValueOnce({
        viewerLogin: 'octocat',
        host: 'github.com',
        reposRoot: '/Users/jd/.cherrystudio/repos',
        items: [REPO_ITEMS[0]],
        stale: true
      })
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectTransient = reject
          })
      )
    render(
      <GitHubRepoWorkspaceSource
        disabled={false}
        onDraftChange={(draft) => {
          draftRef.current = draft
        }}
      />
    )
    fireEvent.click(await screen.findByRole('option', { name: /CherryHQ\/cherry-studio/ }))
    await waitFor(() => expect(rejectTransient).toBeDefined())
    rejectTransient(new Error('Temporary upstream timeout'))
    await waitFor(() =>
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'common.refresh' }).disabled).toBe(false)
    )
    expect(screen.getByRole('option', { name: /CherryHQ\/cherry-studio/ })).toBeTruthy()
    expect(screen.queryByText('Temporary upstream timeout')).toBeNull()
    expect(draftRef.current?.canSubmit).toBe(true)

    // Auth failure during background SWR clears stale repos, disables canSubmit, and shows login card.
    cleanup()
    vi.clearAllMocks()
    let rejectAuth!: (err: Error) => void
    mockReposList
      .mockResolvedValueOnce({
        viewerLogin: 'octocat',
        host: 'github.com',
        reposRoot: '/Users/jd/.cherrystudio/repos',
        items: [REPO_ITEMS[0]],
        stale: true
      })
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectAuth = reject
          })
      )
    render(
      <GitHubRepoWorkspaceSource
        disabled={false}
        onDraftChange={(draft) => {
          draftRef.current = draft
        }}
      />
    )
    fireEvent.click(await screen.findByRole('option', { name: /CherryHQ\/cherry-studio/ }))
    await waitFor(() => expect(rejectAuth).toBeDefined())
    rejectAuth(new PluginError('GH_UNAUTHENTICATED', 'not logged in'))
    expect(await screen.findByText('setup.login_title')).toBeTruthy()
    expect(screen.queryByRole('option')).toBeNull()
    expect(draftRef.current?.canSubmit).toBe(false)
  })

  it('restores an edit selection only when its page arrives, even after a pagination retry', async () => {
    const page2Repo: AccountRepoItem = {
      owner: 'octocat',
      repo: 'archive-tool',
      nameWithOwner: 'octocat/archive-tool',
      description: 'Second page repo',
      isPrivate: false,
      isArchived: false,
      defaultBranch: null,
      pushedAt: '2026-12-01T00:00:00Z',
      url: 'https://github.com/octocat/archive-tool',
      localPath: '/Users/jd/.cherrystudio/repos/octocat/archive-tool',
      isCloned: false
    }

    mockReposList
      .mockResolvedValueOnce({
        viewerLogin: 'octocat',
        host: 'github.com',
        reposRoot: '/Users/jd/.cherrystudio/repos',
        items: REPO_ITEMS,
        hasMore: true,
        endCursor: 'cursor-page-1'
      })
      .mockRejectedValueOnce(new Error('Pagination timeout'))
      .mockResolvedValueOnce({
        viewerLogin: 'octocat',
        host: 'github.com',
        reposRoot: '/Users/jd/.cherrystudio/repos',
        items: [REPO_ITEMS[1], page2Repo],
        hasMore: false,
        endCursor: null
      })

    const onDraftChange = vi.fn()
    render(
      <GitHubRepoWorkspaceSource
        disabled={false}
        initialState={{ nameWithOwner: page2Repo.nameWithOwner }}
        onDraftChange={onDraftChange}
      />
    )

    await screen.findByRole('option', { name: /CherryHQ\/cherry-studio/ })
    expect(onDraftChange).toHaveBeenLastCalledWith(expect.objectContaining({ canSubmit: false }))
    const loadMoreBtn = screen.getByRole('button', { name: 'workspace.source.github_repo.load_more' })
    fireEvent.click(loadMoreBtn)

    expect(await screen.findByText('Pagination timeout')).toBeTruthy()
    expect(mockReposList).toHaveBeenLastCalledWith(
      { limit: 50, cursor: 'cursor-page-1' },
      { signal: expect.any(AbortSignal) }
    )

    // Existing items stay visible and retrying Load more succeeds.
    fireEvent.click(screen.getByRole('button', { name: 'workspace.source.github_repo.load_more' }))
    expect((await screen.findByRole('option', { name: /octocat\/archive-tool/ })).getAttribute('aria-selected')).toBe(
      'true'
    )
    expect(onDraftChange).toHaveBeenLastCalledWith(expect.objectContaining({ canSubmit: true }))
    expect(screen.getAllByRole('option')).toHaveLength(3)
    expect(screen.queryByRole('button', { name: 'workspace.source.github_repo.load_more' })).toBeNull()
    expect(screen.queryByText('Pagination timeout')).toBeNull()
  })

  it('shows one rate limit notice and retries loading account repositories without flashing the empty list', async () => {
    const notice = 'GitHub API rate limit exceeded. Please wait a moment and retry.'
    mockReposList.mockRejectedValueOnce(new PluginError(PluginErrorCode.RATE_LIMITED, notice))

    let resolveRetry!: (value: {
      viewerLogin: string
      host: string
      reposRoot: string
      items: readonly AccountRepoItem[]
    }) => void
    mockReposList.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRetry = resolve
        })
    )

    render(<GitHubRepoWorkspaceSource disabled={false} onDraftChange={() => {}} />)

    expect(await screen.findByText(notice)).toBeTruthy()
    expect(document.body.textContent?.match(/rate limit/gi)).toHaveLength(1)
    expect(document.body.textContent).not.toMatch(/documentation_url|"status"|[{}]/)
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))

    await waitFor(() => expect(mockReposList).toHaveBeenCalledTimes(2))
    expect(mockReposList).toHaveBeenLastCalledWith({ limit: 50, force: true }, expect.anything())
    expect(screen.getByText(notice)).toBeTruthy()
    expect(screen.queryByText('workspace.source.github_repo.empty')).toBeNull()

    resolveRetry({
      viewerLogin: 'octocat',
      host: 'github.com',
      reposRoot: '/Users/jd/.cherrystudio/repos',
      items: REPO_ITEMS
    })

    expect(await screen.findByRole('option', { name: /CherryHQ\/cherry-studio/ })).toBeTruthy()
    expect(screen.queryByText(notice)).toBeNull()
  })

  it('invalidates selection when refresh fails, discloses truncated lists, and supports composite listbox arrow navigation', async () => {
    const draftRef: { current: AgentWorkspaceSourceDraft | null } = { current: null }
    mockReposList.mockResolvedValueOnce({
      viewerLogin: 'octocat',
      host: 'github.com',
      reposRoot: '/Users/jd/.cherrystudio/repos',
      items: REPO_ITEMS,
      hasMore: true
    })

    render(
      <GitHubRepoWorkspaceSource
        disabled={false}
        onDraftChange={(draft) => {
          draftRef.current = draft
        }}
      />
    )

    const firstOption = await screen.findByRole('option', { name: /CherryHQ\/cherry-studio/ })
    const secondOption = screen.getByRole('option', { name: /octocat\/secret-notes/ })
    expect(screen.getByText('workspace.source.github_repo.truncated_hint')).toBeTruthy()

    // Composite roving tabindex: only one option enters the Tab sequence.
    expect(firstOption.tabIndex).toBe(0)
    expect(secondOption.tabIndex).toBe(-1)

    firstOption.focus()
    fireEvent.keyDown(firstOption, { key: 'ArrowDown' })
    await waitFor(() => {
      expect(secondOption.getAttribute('aria-selected')).toBe('true')
      expect(secondOption.tabIndex).toBe(0)
      expect(firstOption.tabIndex).toBe(-1)
      expect(document.activeElement).toBe(secondOption)
      expect(draftRef.current?.canSubmit).toBe(true)
    })

    fireEvent.keyDown(secondOption, { key: 'Home' })
    await waitFor(() => {
      expect(firstOption.getAttribute('aria-selected')).toBe('true')
      expect(document.activeElement).toBe(firstOption)
    })

    fireEvent.keyDown(firstOption, { key: 'End' })
    await waitFor(() => {
      expect(secondOption.getAttribute('aria-selected')).toBe('true')
      expect(document.activeElement).toBe(secondOption)
    })

    // Failed refresh hides the list and invalidates any previously selected item.
    mockReposList.mockRejectedValueOnce(new Error('Network offline'))
    fireEvent.click(screen.getByRole('button', { name: 'common.refresh' }))

    expect(await screen.findByText('Network offline')).toBeTruthy()
    expect(draftRef.current?.canSubmit).toBe(false)
  })

  it('restores initialState selection, runs preflight, and forwards GITHUB_CLONE_PROGRESS_EVENT with cleanup', async () => {
    const draftRef: { current: AgentWorkspaceSourceDraft | null } = { current: null }
    render(
      <GitHubRepoWorkspaceSource
        disabled={false}
        initialState={{ nameWithOwner: 'octocat/secret-notes' }}
        onDraftChange={(draft) => {
          draftRef.current = draft
        }}
      />
    )

    const option = await screen.findByRole('option', { name: /octocat\/secret-notes/ })
    expect(option.getAttribute('aria-selected')).toBe('true')
    expect(draftRef.current).toMatchObject({
      canSubmit: true,
      executionMode: 'background',
      formState: { nameWithOwner: 'octocat/secret-notes' }
    })

    expect(await draftRef.current!.preflight!(new AbortController().signal)).toEqual({ status: 'background' })

    mockReposPreflightClone.mockResolvedValueOnce({
      status: 'ready',
      path: '/Users/jd/.cherrystudio/repos/octocat/secret-notes'
    })
    expect(await draftRef.current!.preflight!(new AbortController().signal)).toEqual({
      status: 'ready',
      path: '/Users/jd/.cherrystudio/repos/octocat/secret-notes',
      suggestedName: 'secret-notes',
      suggestedIcon: 'url:https://avatars.githubusercontent.com/u/583231?s=64'
    })

    let resolveClone!: (value: { path: string; reused: boolean }) => void
    mockReposClone.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveClone = resolve
        })
    )
    const reported: unknown[] = []
    const controller = new AbortController()
    const preparePromise = draftRef.current!.prepare(controller.signal, {
      signal: controller.signal,
      operationId: 'op-gh-1',
      reportProgress: (update) => reported.push(update)
    })

    await waitFor(() => expect(resolveClone).toBeDefined())
    for (const listener of eventListeners.get(GITHUB_CLONE_PROGRESS_EVENT) ?? []) {
      listener({ operationId: 'op-other', statusLine: 'ignore' } satisfies GitHubCloneProgressPayload)
      listener({
        operationId: 'op-gh-1',
        statusLine: 'Receiving objects:  75%',
        percent: 75,
        logLines: ['remote: Counting objects: 100%']
      } satisfies GitHubCloneProgressPayload)
    }
    expect(reported).toEqual([
      {
        statusLine: 'Receiving objects:  75%',
        percent: 75,
        logLines: ['remote: Counting objects: 100%']
      }
    ])

    resolveClone({ path: '/Users/jd/.cherrystudio/repos/octocat/secret-notes', reused: false })
    await expect(preparePromise).resolves.toMatchObject({
      path: '/Users/jd/.cherrystudio/repos/octocat/secret-notes',
      suggestedName: 'secret-notes'
    })
    expect(mockReposClone).toHaveBeenLastCalledWith(
      { owner: 'octocat', repo: 'secret-notes', operationId: 'op-gh-1' },
      { signal: controller.signal }
    )
    expect(mockUnsubscribe).toHaveBeenCalledWith(GITHUB_CLONE_PROGRESS_EVENT)
  })
})
