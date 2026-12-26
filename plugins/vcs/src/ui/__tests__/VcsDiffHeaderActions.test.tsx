// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentDiffHeaderActionProps } from '@cherrystudio/plugin-sdk/ui/agent'

import { VCS_TURN_SNAPSHOTS_UPDATED_EVENT, type VcsTurnSnapshotsUpdatedPayload } from '../../events'
import type { GitRefItem } from '../../server/rpcContract'
import { VcsDiffHeaderActions } from '../VcsDiffHeaderActions'
import { makeVcsTargetScopeId } from '../vcsDiffScopeIds'

const mockSetTargetBranch = vi.fn()
const mockNotify = vi.fn()

const mockRpc = {
  changes: {
    setTargetBranch: (...args: unknown[]) => mockSetTargetBranch(...args)
  }
}

type EventListener = (payload: unknown, scope?: Readonly<Record<string, string>>) => void
const eventListeners = new Map<string, Set<EventListener>>()

function emitPluginEvent(event: string, payload: unknown, scope?: Readonly<Record<string, string>>) {
  for (const listener of eventListeners.get(event) ?? []) {
    listener(payload, scope)
  }
}

vi.mock('@cherrystudio/plugin-sdk/ui', async () => {
  const react = await import('react')
  return {
    useWindow: () => ({ notify: mockNotify, openExternalUrl: vi.fn(async () => {}) }),
    usePluginRpcClient: () => mockRpc,
    usePluginTranslation: () => ({ t: (key: string) => key }),
    usePluginEvent: (event: string, handler: EventListener) => {
      react.useEffect(() => {
        const set = eventListeners.get(event) ?? new Set()
        set.add(handler)
        eventListeners.set(event, set)
        return () => {
          set.delete(handler)
        }
      }, [event, handler])
    }
  }
})

let latestOnSelect: ((item: GitRefItem) => void) | null = null
let latestActiveRef: string | undefined

vi.mock('../GitRefPickerPopover', () => ({
  useGitRefPicker: () => ({ actions: { selectItem: (item: GitRefItem) => latestOnSelect?.(item) } }),
  GitRefPicker: {
    Root: ({
      activeRef,
      onSelect,
      children
    }: {
      activeRef?: string
      onSelect: (item: GitRefItem) => void
      children: React.ReactNode
    }) => {
      latestOnSelect = onSelect
      latestActiveRef = activeRef
      return <>{children}</>
    },
    Trigger: ({ text, testId }: { text: string; testId: string }) => (
      <button type="button" data-testid={testId} data-active-ref={latestActiveRef}>
        {text}
      </button>
    ),
    Content: () => null,
    List: () => null,
    BranchRow: () => null
  }
}))

const REF_MAIN: GitRefItem = {
  ref: 'refs/heads/main',
  name: 'main',
  kind: 'local',
  isCurrent: false,
  isDefault: true,
  isWorktree: false
}

const REF_RELEASE_1: GitRefItem = {
  ref: 'refs/remotes/origin/release-1',
  name: 'origin/release-1',
  kind: 'remote',
  isCurrent: false,
  isDefault: false,
  isWorktree: false
}

const REF_RELEASE_2: GitRefItem = {
  ref: 'refs/remotes/origin/release-2',
  name: 'origin/release-2',
  kind: 'remote',
  isCurrent: false,
  isDefault: false,
  isWorktree: false
}

function makeProps(overrides?: {
  scope?: Partial<AgentDiffHeaderActionProps['scope']>
  scopeDescriptor?: Partial<AgentDiffHeaderActionProps['scopeDescriptor']>
  refresh?: () => void
}): AgentDiffHeaderActionProps {
  return {
    scope: {
      sessionId: 's1',
      workspaceId: 'ws-1',
      workspacePath: '/ws',
      isStreaming: false,
      ...overrides?.scope
    },
    scopeDescriptor: {
      id: makeVcsTargetScopeId(REF_MAIN.ref),
      kind: 'comparison',
      group: 'workspace',
      label: 'vs main',
      ...overrides?.scopeDescriptor
    },
    files: [],
    selectedFile: null,
    refresh: overrides?.refresh ?? vi.fn()
  }
}

describe('VcsDiffHeaderActions', () => {
  beforeEach(() => {
    eventListeners.clear()
    latestOnSelect = null
    mockSetTargetBranch.mockReset()
    mockNotify.mockReset()
  })

  afterEach(() => {
    cleanup()
  })

  it('only renders the target picker for comparison scopes with a target ref', () => {
    const view = render(
      <VcsDiffHeaderActions {...makeProps({ scopeDescriptor: { id: 'vcs:working', kind: 'workspace' } })} />
    )
    expect(screen.queryByTestId('vcs-diff-base-ref-picker')).toBeNull()
    view.rerender(<VcsDiffHeaderActions {...makeProps()} />)
    expect(screen.getByTestId('vcs-diff-base-ref-picker').textContent).toBe('main')
  })

  it('keeps confirmed target while save is in flight and restores it with an error notification on failure', async () => {
    let rejectSave!: (err: Error) => void
    mockSetTargetBranch.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectSave = reject
        })
    )
    const refresh = vi.fn()

    render(<VcsDiffHeaderActions {...makeProps({ refresh })} />)

    expect(screen.getByTestId('vcs-diff-base-ref-picker').getAttribute('data-active-ref')).toBe('refs/heads/main')

    act(() => {
      latestOnSelect?.(REF_RELEASE_1)
    })
    await waitFor(() => expect(mockSetTargetBranch).toHaveBeenCalledTimes(1))

    // Before persistence succeeds, the picker keeps the confirmed target instead of an unconfirmed ref.
    expect(screen.getByTestId('vcs-diff-base-ref-picker').getAttribute('data-active-ref')).toBe('refs/heads/main')
    expect(screen.getByTestId('vcs-diff-base-ref-picker').textContent).toBe('main')

    await act(async () => {
      rejectSave(new Error('disk full'))
    })

    await waitFor(() =>
      expect(mockNotify).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'error',
          description: 'disk full'
        })
      )
    )
    expect(screen.getByTestId('vcs-diff-base-ref-picker').getAttribute('data-active-ref')).toBe('refs/heads/main')
    expect(refresh).not.toHaveBeenCalled()
  })

  it('serializes rapid target selections and refreshes after the latest save succeeds', async () => {
    let resolveFirst!: (value: { branch: string }) => void
    let resolveSecond!: (value: { branch: string }) => void
    const callOrder: string[] = []

    mockSetTargetBranch
      .mockImplementationOnce((input: { targetBranch: string }) => {
        callOrder.push(`call:${input.targetBranch}`)
        return new Promise((resolve) => {
          resolveFirst = resolve
        })
      })
      .mockImplementationOnce((input: { targetBranch: string }) => {
        callOrder.push(`call:${input.targetBranch}`)
        return new Promise((resolve) => {
          resolveSecond = resolve
        })
      })
    const refresh = vi.fn()

    render(<VcsDiffHeaderActions {...makeProps({ refresh })} />)

    act(() => {
      latestOnSelect?.(REF_RELEASE_1)
    })
    await waitFor(() => expect(callOrder).toEqual(['call:refs/remotes/origin/release-1']))

    act(() => {
      latestOnSelect?.(REF_RELEASE_2)
    })
    expect(callOrder).toEqual(['call:refs/remotes/origin/release-1'])

    await act(async () => {
      resolveFirst({ branch: REF_RELEASE_1.ref })
    })
    await waitFor(() =>
      expect(callOrder).toEqual(['call:refs/remotes/origin/release-1', 'call:refs/remotes/origin/release-2'])
    )
    expect(screen.getByTestId('vcs-diff-base-ref-picker').getAttribute('data-active-ref')).toBe('refs/heads/main')
    expect(refresh).not.toHaveBeenCalled()

    await act(async () => {
      resolveSecond({ branch: REF_RELEASE_2.ref })
    })
    await waitFor(() =>
      expect(screen.getByTestId('vcs-diff-base-ref-picker').getAttribute('data-active-ref')).toBe(REF_RELEASE_2.ref)
    )
    expect(screen.getByTestId('vcs-diff-base-ref-picker').textContent).toBe('origin/release-2')
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('refreshes scope data on matching turn snapshot events only', async () => {
    const refresh = vi.fn()
    render(<VcsDiffHeaderActions {...makeProps({ refresh })} />)

    await act(async () => {
      emitPluginEvent(
        VCS_TURN_SNAPSHOTS_UPDATED_EVENT,
        {
          sessionId: 'other-session',
          workspacePath: '/ws',
          assistantMessageId: 'm1'
        } satisfies VcsTurnSnapshotsUpdatedPayload,
        { sessionId: 'other-session' }
      )
    })
    expect(refresh).not.toHaveBeenCalled()

    await act(async () => {
      emitPluginEvent(
        VCS_TURN_SNAPSHOTS_UPDATED_EVENT,
        {
          sessionId: 's1',
          workspacePath: '/ws',
          assistantMessageId: 'm2'
        } satisfies VcsTurnSnapshotsUpdatedPayload,
        { sessionId: 's1' }
      )
    })
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})
