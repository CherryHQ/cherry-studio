// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { type ButtonHTMLAttributes, createContext, type ReactNode, use, useEffect, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PluginError } from '@cherrystudio/plugin-sdk'
import type { AgentSessionSummary, AgentSummary, WorkspaceSummary } from '@cherrystudio/plugin-sdk/api'
import { gitWorktreeHeadMoved } from '@cherrystudio/plugin-vcs/contract'

import {
  buildPrWorktreeBranchName,
  extractHostFromPrKey,
  GitHubPrAgentDrawer,
  MATCH_WORKSPACE_BATCH_SIZE
} from '../GitHubPrAgentDrawer'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const persistStore = new Map<string, unknown>()
const persistListeners = new Map<string, Set<() => void>>()

function setPersistValue(key: string, value: unknown) {
  persistStore.set(key, value)
  for (const listener of persistListeners.get(key) ?? []) listener()
}

function updatePersistValue<T>(key: string, initialValue: T, next: T | ((prev: T) => T)) {
  const current = persistStore.has(key) ? (persistStore.get(key) as T) : initialValue
  const resolved = typeof next === 'function' ? (next as (prev: T) => T)(current) : next
  setPersistValue(key, resolved)
}

const mockNotify = vi.fn()
const mockAgentList = vi.fn<() => Promise<readonly AgentSummary[]>>()
const mockSessionGet = vi.fn<(id: string) => Promise<AgentSessionSummary | null>>()
const mockSessionCreate =
  vi.fn<(input: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<AgentSessionSummary>>()
const mockSessionOpen = vi.fn<(id: string) => void>()
const mockSessionRequestDeletion = vi.fn<(id: string) => Promise<boolean>>()
const mockWorkspaceList = vi.fn<() => Promise<readonly WorkspaceSummary[]>>()
const mockWorkspaceRegister = vi.fn<(path: string, name?: string) => Promise<WorkspaceSummary>>()
const mockPickDirectory = vi.fn<() => Promise<string | null>>()
const mockMatchLocalWorkspaces = vi.fn<
  (input: { owner: string; repo: string; workspacePaths: string[] }) => Promise<{
    matches: Array<{ path: string; remoteName: string }>
  }>
>()
const mockCloneRepo = vi.fn<(input: { owner: string; repo: string }) => Promise<{ path: string; reused: boolean }>>()

const capturedConversations: Array<{
  sessionId: string
  getContext?: () => Array<{ id: string; content: string }>
}> = []

const mockApi = {
  agent: {
    list: () => mockAgentList(),
    sessions: {
      get: (id: string) => mockSessionGet(id),
      create: (input: Record<string, unknown>, opts?: Record<string, unknown>) => mockSessionCreate(input, opts),
      open: (id: string) => mockSessionOpen(id),
      requestDeletion: (id: string) => mockSessionRequestDeletion(id)
    }
  },
  workspace: {
    list: () => mockWorkspaceList(),
    register: (p: string, name?: string) => mockWorkspaceRegister(p, name)
  },
  files: {
    pickDirectory: () => mockPickDirectory()
  }
}

vi.mock('@cherrystudio/plugin-sdk/ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  usePluginApi: () => mockApi,
  useWindow: () => ({ notify: mockNotify, openExternalUrl: vi.fn(async () => {}) }),
  usePersistCache: <T,>(key: string, initialValue: T) => {
    const [, bump] = useState(0)
    useEffect(() => {
      const listener = () => bump((n) => n + 1)
      let set = persistListeners.get(key)
      if (!set) {
        set = new Set()
        persistListeners.set(key, set)
      }
      set.add(listener)
      return () => {
        set.delete(listener)
      }
    }, [key])
    const value = persistStore.has(key) ? (persistStore.get(key) as T) : initialValue
    return [value, (next: T | ((prev: T) => T)) => updatePersistValue(key, initialValue, next)] as const
  },
  usePluginRpcClient: () => ({
    inbox: {
      matchLocalWorkspaces: (input: { owner: string; repo: string; workspacePaths: string[] }) =>
        mockMatchLocalWorkspaces(input),
      cloneRepo: (input: { owner: string; repo: string }) => mockCloneRepo(input)
    }
  }),
  usePluginTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}))

vi.mock('@cherrystudio/plugin-sdk/ui/agent', () => ({
  formatWorkspaceEnvironmentName: (name: string) =>
    name.endsWith(')') && name.lastIndexOf(' (') > 0 ? name.slice(name.lastIndexOf(' (') + 2, -1) : name,
  AgentConversation: ({
    sessionId,
    toolbar,
    getContext
  }: {
    sessionId: string
    toolbar?: ReactNode
    getContext?: () => Array<{ id: string; content: string }>
  }) => {
    capturedConversations.push({ sessionId, getContext })
    const ctx = getContext?.() ?? []
    return (
      <div
        data-testid="mock-agent-conversation"
        data-session-id={sessionId}
        data-context-id={ctx[0]?.id ?? ''}
        data-context-content={ctx[0]?.content ?? ''}>
        {toolbar}
      </div>
    )
  }
}))

const SelectContext = createContext<{ value?: string; onValueChange?: (v: string) => void }>({})

vi.mock('@cherrystudio/ui', () => ({
  Badge: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <span className={className}>{children}</span>
  ),
  Button: ({ children, type = 'button', ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type={type} {...props}>
      {children}
    </button>
  ),
  Checkbox: ({ checked, onCheckedChange }: { checked?: boolean; onCheckedChange?: (checked: boolean) => void }) => (
    <input type="checkbox" checked={Boolean(checked)} onChange={(e) => onCheckedChange?.(e.target.checked)} />
  ),
  DropdownMenu: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({
    children,
    onSelect,
    disabled
  }: {
    children?: ReactNode
    onSelect?: () => void
    disabled?: boolean
  }) => (
    <button type="button" disabled={disabled} onClick={onSelect}>
      {children}
    </button>
  ),
  DropdownMenuSeparator: () => <hr />,
  Select: ({
    value,
    onValueChange,
    children
  }: {
    value?: string
    onValueChange?: (v: string) => void
    children?: ReactNode
  }) => <SelectContext value={{ value, onValueChange }}>{children}</SelectContext>,
  SelectTrigger: ({
    children,
    'aria-label': ariaLabel,
    id
  }: {
    children?: ReactNode
    'aria-label'?: string
    id?: string
  }) => {
    const ctx = use(SelectContext)
    return (
      <div data-testid={`select-${ariaLabel ?? id ?? 'unknown'}`} data-value={ctx.value ?? ''}>
        {children}
      </div>
    )
  },
  SelectValue: () => {
    const ctx = use(SelectContext)
    return <span>{ctx.value ?? ''}</span>
  },
  SelectContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SelectItem: ({ value, children }: { value: string; children?: ReactNode }) => {
    const ctx = use(SelectContext)
    return (
      <button type="button" data-select-item={value} onClick={() => ctx.onValueChange?.(value)}>
        {children}
      </button>
    )
  },
  Tooltip: ({ children }: { children?: ReactNode }) => <>{children}</>
}))

const OID_A = 'a'.repeat(40)
const OID_B = 'b'.repeat(40)

describe('GitHubPrAgentDrawer (B1, B2, B3, B4, B6)', () => {
  beforeEach(() => {
    persistStore.clear()
    persistListeners.clear()
    capturedConversations.length = 0
    vi.clearAllMocks()

    mockAgentList.mockResolvedValue([{ id: 'agent-1', name: 'Claude Code', type: 'claude-code' } as AgentSummary])
    mockWorkspaceList.mockResolvedValue([{ id: 'ws-a', name: 'repo-a', path: '/ws/repo-a' }])
    mockMatchLocalWorkspaces.mockResolvedValue({ matches: [{ path: '/ws/repo-a', remoteName: 'upstream' }] })
    mockSessionGet.mockResolvedValue(null)
    mockSessionCreate.mockResolvedValue({
      id: 'sess-created',
      agentId: 'agent-1',
      name: 'PR session'
    } as AgentSessionSummary)
    mockSessionRequestDeletion.mockResolvedValue(true)
  })

  afterEach(() => {
    cleanup()
  })

  it('B6: builds valid Git branch names for .LOCK suffixes, consecutive dots, and 48-char truncation', () => {
    expect(buildPrWorktreeBranchName(42, 'fix.LOCK')).toBe('pr/42-fix-lock')
    expect(buildPrWorktreeBranchName(42, 'feat/fix.LOCK.LOCK')).not.toMatch(/\.lock$/i)
    expect(buildPrWorktreeBranchName(42, `${'a'.repeat(43)}.LOCK-extra`)).not.toMatch(/\.lock$/i)
    expect(buildPrWorktreeBranchName(42, 'foo..bar')).not.toContain('..')
    expect(extractHostFromPrKey('ghe.corp.internal::alice\0org/app#42')).toBe('ghe.corp.internal')
  })

  it('B1: isolates drawer instances by PR identity key and never lets a late PR A creation hijack PR B', async () => {
    const prKeyA = 'github.com::alice\0org/repo-a#10'
    const prKeyB = 'github.com::alice\0org/repo-b#20'

    const createADeferred = deferred<AgentSessionSummary>()
    const sessionA: AgentSessionSummary = { id: 'sess-a', agentId: 'agent-1', name: 'PR #10: A' } as AgentSessionSummary
    const sessionB: AgentSessionSummary = { id: 'sess-b', agentId: 'agent-1', name: 'PR #20: B' } as AgentSessionSummary

    setPersistValue('pr_agent_sessions', { [prKeyB]: ['sess-b'] })
    mockSessionGet.mockImplementation(async (id) => (id === 'sess-b' ? sessionB : id === 'sess-a' ? sessionA : null))
    mockSessionCreate.mockImplementationOnce(() => createADeferred.promise)

    const { rerender } = render(
      <GitHubPrAgentDrawer
        key={prKeyA}
        prKey={prKeyA}
        owner="org"
        repo="repo-a"
        detail={{ number: 10, title: 'PR A', headRefName: 'feat-a', headRefOid: OID_A }}
        onClose={vi.fn()}
      />
    )

    // Opening an unlinked PR auto-creates a session with defaults; keep that creation in flight.
    await waitFor(() => expect(mockSessionCreate).toHaveBeenCalledTimes(1))

    // Switch to PR B while PR A's session creation is still in flight.
    rerender(
      <GitHubPrAgentDrawer
        key={prKeyB}
        prKey={prKeyB}
        owner="org"
        repo="repo-b"
        detail={{ number: 20, title: 'PR B', headRefName: 'feat-b', headRefOid: OID_B }}
        onClose={vi.fn()}
      />
    )

    const convB = await screen.findByTestId('mock-agent-conversation')
    expect(convB.getAttribute('data-session-id')).toBe('sess-b')
    expect(convB.getAttribute('data-context-id')).toBe(prKeyB)

    // Now PR A's creation completes LATE (reversed completion order).
    await act(async () => {
      createADeferred.resolve(sessionA)
      await Promise.resolve()
    })

    // Late session A is recorded under PR A's persisted list, but PR B's active conversation and cleanup target remain B!
    expect((persistStore.get('pr_agent_sessions') as Record<string, string[]>)[prKeyA]).toEqual(['sess-a'])
    expect((persistStore.get('pr_agent_sessions') as Record<string, string[]>)[prKeyB]).toEqual(['sess-b'])
    const convAfter = screen.getByTestId('mock-agent-conversation')
    expect(convAfter.getAttribute('data-session-id')).toBe('sess-b')
    expect(convAfter.getAttribute('data-context-id')).toBe(prKeyB)
    expect(JSON.parse(convAfter.getAttribute('data-context-content')!)).toMatchObject({
      host: 'github.com',
      owner: 'org',
      repo: 'repo-b',
      number: 20
    })

    // Cleanup on B must target sess-b, never sess-a.
    fireEvent.click(screen.getByTestId('github-pr-agent-cleanup-btn'))
    await waitFor(() => expect(mockSessionRequestDeletion).toHaveBeenCalledWith('sess-b'))
    expect((persistStore.get('pr_agent_sessions') as Record<string, string[]>)[prKeyA]).toEqual(['sess-a'])
  })

  it('B2: batches >200 workspaces, distinguishes match error vs no match, blocks unmatched worktree, and re-verifies remote on auto-create', async () => {
    const workspaces: WorkspaceSummary[] = Array.from({ length: 245 }, (_, i) => ({
      id: `ws-${i}`,
      name: `repo-${i}`,
      path: `/ws/repo-${i}`
    }))
    mockWorkspaceList.mockResolvedValue(workspaces)

    const batchSizes: number[] = []
    let matchCallCount = 0
    mockMatchLocalWorkspaces.mockImplementation(async ({ workspacePaths }) => {
      batchSizes.push(workspacePaths.length)
      matchCallCount += 1
      // The third call is the execution-time re-verification made by auto-create.
      if (matchCallCount === 3) return { matches: [] }
      return {
        matches: workspacePaths.includes('/ws/repo-240') ? [{ path: '/ws/repo-240', remoteName: 'upstream' }] : []
      }
    })

    const prKey = 'ghe.corp.internal::alice\0org/app#42'
    const { unmount } = render(
      <GitHubPrAgentDrawer
        key={prKey}
        prKey={prKey}
        owner="org"
        repo="app"
        detail={{ number: 42, title: 'Fix', headRefName: 'fix.LOCK', headRefOid: OID_A }}
        onClose={vi.fn()}
      />
    )

    await waitFor(() => expect(screen.getByText(/pr\.agent\.worktree_remote_mismatch/)).toBeTruthy())
    expect(batchSizes).toEqual([MATCH_WORKSPACE_BATCH_SIZE, 45, 1])
    // Must NEVER fall back to 'origin' or create a worktree session on an unverified remote!
    expect(mockSessionCreate).not.toHaveBeenCalled()
    expect(screen.getByTestId<HTMLButtonElement>('github-pr-agent-create').disabled).toBe(true)
    unmount()

    // Now test RPC match failure vs no match, plus unchecking isolated worktree for a standard session.
    mockWorkspaceList.mockResolvedValue([{ id: 'ws-other', name: 'other', path: '/ws/other' }])
    mockMatchLocalWorkspaces.mockReset()
    mockMatchLocalWorkspaces.mockRejectedValueOnce(new Error('RPC timeout'))

    render(
      <GitHubPrAgentDrawer
        key={`${prKey}-err`}
        prKey={`${prKey}-err`}
        owner="org"
        repo="app"
        detail={{ number: 42, title: 'Fix', headRefName: 'fix', headRefOid: OID_A }}
        onClose={vi.fn()}
      />
    )

    expect(await screen.findByTestId('github-pr-agent-match-error')).toBeTruthy()
    expect(screen.queryByText(/pr\.agent\.no_matched_workspace/)).toBeNull()
    expect(screen.getByTestId<HTMLButtonElement>('github-pr-agent-create').disabled).toBe(true)

    // Retry matching -> returns empty (no match). Isolated worktree still stays blocked.
    mockMatchLocalWorkspaces.mockResolvedValueOnce({ matches: [] })
    fireEvent.click(screen.getByTestId('github-pr-agent-retry-match'))
    expect(await screen.findByText(/pr\.agent\.no_matched_workspace/)).toBeTruthy()
    expect(screen.getByTestId<HTMLButtonElement>('github-pr-agent-create').disabled).toBe(true)

    // Unchecking isolated worktree now allows onboarding to create a regular session with the chosen workspace.
    mockSessionCreate.mockResolvedValueOnce({
      id: 'sess-normal',
      agentId: 'agent-1',
      name: 'PR #42: Fix'
    } as AgentSessionSummary)
    const checkbox = screen.getByRole('checkbox')
    fireEvent.click(checkbox)
    await waitFor(() => expect(mockSessionCreate).toHaveBeenCalledTimes(1))
    expect(mockSessionCreate.mock.calls[0][0]).toMatchObject({
      workspaceId: 'ws-other',
      provisioner: undefined
    })
    expect(persistStore.get('pr_agent_use_worktree')).toBe(false)
    expect((await screen.findByTestId('mock-agent-conversation')).getAttribute('data-session-id')).toBe('sess-normal')
  })

  it('B3: passes expectedCommitOid and verified remote, and prompts PR refresh when head moved', async () => {
    const prKey = 'github.com::alice\0org/app#55'
    const onRefreshDetail = vi.fn()
    mockSessionCreate.mockRejectedValueOnce(
      PluginError.fromJSON({ code: gitWorktreeHeadMoved, message: 'Revision mismatch' })
    )

    render(
      <GitHubPrAgentDrawer
        key={prKey}
        prKey={prKey}
        owner="org"
        repo="app"
        detail={{ number: 55, title: 'Head move', headRefName: 'fix.LOCK', headRefOid: OID_A }}
        onRefreshDetail={onRefreshDetail}
        onClose={vi.fn()}
      />
    )

    await waitFor(() => expect(mockSessionCreate).toHaveBeenCalledTimes(1))
    expect(mockSessionCreate.mock.calls[0][0]).toMatchObject({
      provisioner: {
        pluginId: 'builtin.vcs',
        provisionerId: 'worktree',
        options: {
          branch: 'pr/55-fix-lock',
          fetchRemote: 'upstream',
          fetchRef: 'refs/pull/55/head',
          expectedCommitOid: OID_A,
          allowBranchFallback: true
        }
      }
    })

    const refreshBtn = await screen.findByTestId('github-pr-agent-refresh-pr')
    expect(screen.getByText('pr.agent.head_moved')).toBeTruthy()
    fireEvent.click(refreshBtn)
    await waitFor(() => expect(onRefreshDetail).toHaveBeenCalledTimes(1))
  })

  it('B4: prunes only confirmed-missing sessions, preserves transient failures with retry, and keeps concurrently added IDs', async () => {
    const prKey = 'github.com::alice\0org/app#88'
    setPersistValue('pr_agent_sessions', { [prKey]: ['s-missing', 's-flaky', 's-live'] })

    const liveDeferred = deferred<AgentSessionSummary | null>()
    const liveSession: AgentSessionSummary = { id: 's-live', agentId: 'agent-1', name: 'Live' } as AgentSessionSummary
    const flakySession: AgentSessionSummary = {
      id: 's-flaky',
      agentId: 'agent-1',
      name: 'Flaky'
    } as AgentSessionSummary
    const addedSession: AgentSessionSummary = {
      id: 's-added',
      agentId: 'agent-1',
      name: 'Added'
    } as AgentSessionSummary

    let flakyFail = true
    mockSessionGet.mockImplementation(async (id) => {
      if (id === 's-missing') return null
      if (id === 's-flaky') {
        if (flakyFail) throw new Error('IPC transient error')
        return flakySession
      }
      if (id === 's-live') return liveDeferred.promise
      if (id === 's-added') return addedSession
      return null
    })

    render(
      <GitHubPrAgentDrawer
        key={prKey}
        prKey={prKey}
        owner="org"
        repo="app"
        detail={{ number: 88, title: 'Transient', headRefName: 'feat' }}
        onClose={vi.fn()}
      />
    )

    // While initial sessions.get is still in flight, a new session association arrives for this PR.
    await act(async () => {
      updatePersistValue<Record<string, readonly string[]>>('pr_agent_sessions', {}, (prev) => ({
        ...prev,
        [prKey]: ['s-added', ...(prev[prKey] ?? [])]
      }))
      liveDeferred.resolve(liveSession)
      await Promise.resolve()
    })

    // Only s-missing is pruned; s-added, s-flaky, and s-live are all preserved!
    await waitFor(() => {
      expect((persistStore.get('pr_agent_sessions') as Record<string, string[]>)[prKey]).toEqual([
        's-added',
        's-flaky',
        's-live'
      ])
    })

    // Retry banner is shown for the transiently failed session.
    const retryBtn = await screen.findByTestId('github-pr-agent-retry-sessions')
    flakyFail = false
    fireEvent.click(retryBtn)

    await waitFor(() => expect(screen.queryByTestId('github-pr-agent-sessions-error')).toBeNull())
    expect((persistStore.get('pr_agent_sessions') as Record<string, string[]>)[prKey]).toEqual([
      's-added',
      's-flaky',
      's-live'
    ])
  })
  it('auto-creates an empty session with remembered agent and workspace defaults and opens chat directly', async () => {
    setPersistValue('pr_agent_last_agent', 'agent-2')
    setPersistValue('pr_repo_workspaces', { 'github.com/org/app': 'ws-b' })
    mockAgentList.mockResolvedValue([
      { id: 'agent-1', name: 'Claude Code', type: 'claude-code' } as AgentSummary,
      { id: 'agent-2', name: 'Pi', type: 'local' } as AgentSummary
    ])
    mockWorkspaceList.mockResolvedValue([
      { id: 'ws-a', name: 'repo-a', path: '/ws/repo-a' },
      { id: 'ws-b', name: 'repo-b', path: '/ws/repo-b' }
    ])
    mockMatchLocalWorkspaces.mockImplementation(async ({ workspacePaths }) => ({
      matches: workspacePaths
        .filter((path) => path === '/ws/repo-a' || path === '/ws/repo-b')
        .map((path) => ({ path, remoteName: path === '/ws/repo-b' ? 'upstream' : 'origin' }))
    }))

    const prKey = 'github.com::alice\0org/app#77'
    render(
      <GitHubPrAgentDrawer
        key={prKey}
        prKey={prKey}
        owner="org"
        repo="app"
        detail={{ number: 77, title: 'Remembered defaults', headRefName: 'feat', headRefOid: OID_A }}
        onClose={vi.fn()}
      />
    )

    const conv = await screen.findByTestId('mock-agent-conversation')
    expect(conv.getAttribute('data-session-id')).toBe('sess-created')
    expect(screen.queryByTestId('github-pr-agent-create')).toBeNull()
    expect(mockSessionCreate).toHaveBeenCalledTimes(1)
    expect(mockSessionCreate.mock.calls[0][0]).toMatchObject({
      agentId: 'agent-2',
      workspaceId: 'ws-b',
      provisioner: {
        pluginId: 'builtin.vcs',
        provisionerId: 'worktree',
        options: { fetchRemote: 'upstream' }
      }
    })
  })

  it('keeps setup without auto-creating when no workspace matches or no agent exists', async () => {
    mockMatchLocalWorkspaces.mockResolvedValue({ matches: [] })

    const prKey = 'github.com::alice\0org/app#78'
    const { unmount } = render(
      <GitHubPrAgentDrawer
        key={prKey}
        prKey={prKey}
        owner="org"
        repo="app"
        detail={{ number: 78, title: 'No match', headRefName: 'feat' }}
        onClose={vi.fn()}
      />
    )

    expect(await screen.findByText(/pr\.agent\.no_matched_workspace/)).toBeTruthy()
    expect(screen.getByTestId<HTMLButtonElement>('github-pr-agent-create').disabled).toBe(true)
    expect(mockSessionCreate).not.toHaveBeenCalled()
    unmount()

    mockMatchLocalWorkspaces.mockResolvedValue({ matches: [{ path: '/ws/repo-a', remoteName: 'upstream' }] })
    mockAgentList.mockResolvedValue([])
    render(
      <GitHubPrAgentDrawer
        key={`${prKey}-no-agent`}
        prKey={`${prKey}-no-agent`}
        owner="org"
        repo="app"
        detail={{ number: 79, title: 'No agent', headRefName: 'feat' }}
        onClose={vi.fn()}
      />
    )

    expect(await screen.findByText(/pr\.agent\.no_agents/)).toBeTruthy()
    expect(screen.getByTestId<HTMLButtonElement>('github-pr-agent-create').disabled).toBe(true)
    expect(mockSessionCreate).not.toHaveBeenCalled()
  })

  it('does not auto-create while a linked session failed to load', async () => {
    const prKey = 'github.com::alice\0org/app#80'
    setPersistValue('pr_agent_sessions', { [prKey]: ['s-flaky'] })
    mockSessionGet.mockRejectedValue(new Error('IPC transient error'))

    render(
      <GitHubPrAgentDrawer
        key={prKey}
        prKey={prKey}
        owner="org"
        repo="app"
        detail={{ number: 80, title: 'Failed read', headRefName: 'feat' }}
        onClose={vi.fn()}
      />
    )

    expect(await screen.findByTestId('github-pr-agent-retry-sessions')).toBeTruthy()
    expect(mockSessionCreate).not.toHaveBeenCalled()
  })

  it('does not auto-recreate after the user cleans up the last linked session', async () => {
    const prKey = 'github.com::alice\0org/app#81'
    setPersistValue('pr_agent_sessions', { [prKey]: ['sess-last'] })
    mockSessionGet.mockResolvedValue({
      id: 'sess-last',
      agentId: 'agent-1',
      name: 'Last session'
    } as AgentSessionSummary)

    render(
      <GitHubPrAgentDrawer
        key={prKey}
        prKey={prKey}
        owner="org"
        repo="app"
        detail={{ number: 81, title: 'Cleanup', headRefName: 'feat' }}
        onClose={vi.fn()}
      />
    )

    expect((await screen.findByTestId('mock-agent-conversation')).getAttribute('data-session-id')).toBe('sess-last')
    fireEvent.click(screen.getByTestId('github-pr-agent-cleanup-btn'))
    await waitFor(() => expect(mockSessionRequestDeletion).toHaveBeenCalledWith('sess-last'))
    expect(await screen.findByTestId('github-pr-agent-create')).toBeTruthy()
    expect(mockSessionCreate).not.toHaveBeenCalled()
  })

  it('respects a persisted non-worktree preference and auto-creates without remote matching', async () => {
    setPersistValue('pr_agent_use_worktree', false)
    mockMatchLocalWorkspaces.mockResolvedValue({ matches: [] })

    const prKey = 'github.com::alice\0org/app#82'
    render(
      <GitHubPrAgentDrawer
        key={prKey}
        prKey={prKey}
        owner="org"
        repo="app"
        detail={{ number: 82, title: 'Plain session', headRefName: 'feat' }}
        onClose={vi.fn()}
      />
    )

    expect((await screen.findByTestId('mock-agent-conversation')).getAttribute('data-session-id')).toBe('sess-created')
    expect(mockSessionCreate).toHaveBeenCalledTimes(1)
    expect(mockSessionCreate.mock.calls[0][0]).toMatchObject({
      workspaceId: 'ws-a',
      provisioner: undefined
    })
  })
  it('keeps the narrow session toolbar inside its container queries so the worktree badge cannot overlap actions', async () => {
    const prKey = 'github.com::alice\0org/app#83'
    setPersistValue('pr_agent_sessions', { [prKey]: ['sess-wide'] })
    mockSessionGet.mockResolvedValue({
      id: 'sess-wide',
      agentId: 'agent-1',
      name: 'Last session',
      environmentId: 'env-1',
      environmentName: 'project (pr/1-feat)',
      workspacePath: '/ws/worktree'
    } as AgentSessionSummary)

    render(
      <GitHubPrAgentDrawer
        key={prKey}
        prKey={prKey}
        owner="org"
        repo="app"
        detail={{ number: 83, title: 'Toolbar', headRefName: 'feat' }}
        onClose={vi.fn()}
      />
    )

    const conversation = await screen.findByTestId('mock-agent-conversation')
    const toolbar = conversation.querySelector<HTMLElement>('[class*="@container/agent"]')
    expect(toolbar).not.toBeNull()

    const sessionTrigger = screen
      .getAllByRole('button', { name: /Last session/ })
      .find((button) => button.className.includes('max-w-[200px]'))!
    expect(sessionTrigger.className).toContain('min-w-0')
    expect(sessionTrigger.className).toContain('shrink')

    const badgeLabel = screen
      .getAllByText('pr/1-feat')
      .find((el) => el.parentElement?.className.includes('@[22rem]/agent:inline-flex'))
    const badge = badgeLabel?.parentElement
    expect(badge?.className).not.toContain('sm:inline-flex')
    expect(badge?.className).toContain('@[22rem]/agent:inline-flex')

    const cleanupLabel = screen.getByText('pr.agent.cleanup')
    expect(cleanupLabel.className).not.toContain('sm:inline')
    expect(cleanupLabel.className).toContain('@[26rem]/agent:inline')
  })
})
