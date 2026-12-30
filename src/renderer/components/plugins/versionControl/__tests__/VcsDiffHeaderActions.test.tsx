// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { VcsRefItem } from '@cherrystudio/protocol/domain/version-control'
import type { AgentDiffHeaderActionProps } from '@renderer/utils/agentPluginSlots'

import { VcsDiffHeaderActions } from '../VcsDiffHeaderActions'

const mockSetTargetBranch = vi.fn()
const mockNotify = vi.fn()

const mockRpc = {
  changes: {
    setTargetBranch: (...args: unknown[]) => mockSetTargetBranch(...args)
  }
}

vi.mock('@renderer/hooks/plugins/pluginScope', () => ({
  useWindow: () => ({ notify: mockNotify }),
  usePluginRpcClient: () => mockRpc,
  usePluginTranslation: () => ({ t: (key: string) => key })
}))

let latestOnSelect: ((item: VcsRefItem) => void) | null = null
let latestActiveRef: string | undefined

vi.mock('../VcsRefPickerPopover', () => ({
  useVcsRefPicker: () => ({ actions: { selectItem: (item: VcsRefItem) => latestOnSelect?.(item) } }),
  VcsRefPicker: {
    Root: ({
      activeRef,
      onSelect,
      children
    }: {
      activeRef?: string
      onSelect: (item: VcsRefItem) => void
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

const REF_MAIN: VcsRefItem = {
  ref: 'refs/heads/main',
  name: 'main',
  kind: 'local',
  isCurrent: false,
  isDefault: true,
  isWorktree: false,
  base: { usingRemote: false, preferRemote: false },
  preferredBase: { usingRemote: false, preferRemote: true }
}

const REF_RELEASE_1: VcsRefItem = {
  ref: 'refs/remotes/origin/release-1',
  name: 'origin/release-1',
  kind: 'remote',
  isCurrent: false,
  isDefault: false,
  isWorktree: false,
  base: { usingRemote: false, preferRemote: false },
  preferredBase: { usingRemote: false, preferRemote: true }
}

const REF_RELEASE_2: VcsRefItem = {
  ref: 'refs/remotes/origin/release-2',
  name: 'origin/release-2',
  kind: 'remote',
  isCurrent: false,
  isDefault: false,
  isWorktree: false,
  base: { usingRemote: false, preferRemote: false },
  preferredBase: { usingRemote: false, preferRemote: true }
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
      id: 'comparison-42',
      comparisonRef: { value: REF_MAIN.ref, label: REF_MAIN.name },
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

  it('serializes rapid target selections and displays only the latest confirmed label', async () => {
    let resolveFirst!: (value: { branch: string; label: string }) => void
    let resolveSecond!: (value: { branch: string; label: string }) => void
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
      resolveFirst({ branch: REF_RELEASE_1.ref, label: REF_RELEASE_1.name })
    })
    await waitFor(() =>
      expect(callOrder).toEqual(['call:refs/remotes/origin/release-1', 'call:refs/remotes/origin/release-2'])
    )
    expect(screen.getByTestId('vcs-diff-base-ref-picker').getAttribute('data-active-ref')).toBe('refs/heads/main')
    expect(refresh).not.toHaveBeenCalled()

    await act(async () => {
      resolveSecond({ branch: REF_RELEASE_2.ref, label: REF_RELEASE_2.name })
    })
    await waitFor(() =>
      expect(screen.getByTestId('vcs-diff-base-ref-picker').getAttribute('data-active-ref')).toBe(REF_RELEASE_2.ref)
    )
    expect(screen.getByTestId('vcs-diff-base-ref-picker').textContent).toBe('origin/release-2')
    expect(refresh).not.toHaveBeenCalled()
  })
})
