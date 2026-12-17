// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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

  it('guides the user when gh CLI is missing or unauthenticated and reloads on recheck', async () => {
    mockAuthStatus
      .mockResolvedValueOnce({ installed: false, authenticated: false, host: 'github.com', username: null })
      .mockResolvedValueOnce({ installed: true, authenticated: false, host: 'github.com', username: null })
      .mockResolvedValueOnce({ installed: true, authenticated: true, host: 'github.com', username: 'octocat' })

    render(<GitHubRepoWorkspaceSource disabled={false} onDraftChange={() => {}} />)

    expect(await screen.findByText('setup.install_title')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'common.recheck' }))

    expect(await screen.findByText('setup.login_title')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'common.recheck' }))

    expect(await screen.findByRole('option', { name: /CherryHQ\/cherry-studio/ })).toBeTruthy()
    expect(mockAuthStatus).toHaveBeenLastCalledWith({ force: true }, { signal: expect.any(AbortSignal) })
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
      expect(mockReposList).toHaveBeenLastCalledWith({ limit: 100, force: true }, { signal: expect.any(AbortSignal) })
    )
  })

  it('surfaces errors and retries loading account repositories without flashing the empty list', async () => {
    mockReposList.mockRejectedValueOnce(new Error('GitHub rate limit exceeded'))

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

    expect(await screen.findByText('GitHub rate limit exceeded')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))

    await waitFor(() => expect(mockReposList).toHaveBeenCalledTimes(2))
    expect(screen.getByText('GitHub rate limit exceeded')).toBeTruthy()
    expect(screen.queryByText('workspace.source.github_repo.empty')).toBeNull()

    resolveRetry({
      viewerLogin: 'octocat',
      host: 'github.com',
      reposRoot: '/Users/jd/.cherrystudio/repos',
      items: REPO_ITEMS
    })

    expect(await screen.findByRole('option', { name: /CherryHQ\/cherry-studio/ })).toBeTruthy()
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
