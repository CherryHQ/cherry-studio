// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { BranchRow, GitRefItem } from '../contract'
import { GitRefPicker } from '../GitRefPickerPopover'
import { VcsDiffHeaderActions } from '../VcsDiffHeaderActions'
import { makeVcsTargetScopeId } from '../vcsDiffScopeIds'
import { WorktreeBaseRefPicker } from '../WorktreeBaseRefPicker'

const worktree = {
  getCachedRefs: vi.fn().mockResolvedValue(null),
  getCurrentBranch: vi.fn(),
  listRefs: vi.fn(),
  getBaseDefaults: vi.fn(),
  setBaseDefault: vi.fn()
}
const changes = {
  setTargetBranch: vi.fn()
}
const rpc = { worktree, changes }
vi.unmock('@cherrystudio/ui')

vi.mock('@renderer/hooks/plugins/pluginScope', () => ({
  useWindow: () => ({ notify: vi.fn(), openExternalUrl: vi.fn(async () => {}) }),
  usePluginEvent: vi.fn(),
  usePluginRpcClient: () => rpc,
  usePluginTranslation: () => ({ t: (key: string, vars?: { ref: string }) => vars?.ref ?? key })
}))

function SimplePicker({
  parentPath = '/repo',
  activeRef,
  onSelect = vi.fn()
}: {
  parentPath?: string
  activeRef?: string
  onSelect?: (item: GitRefItem) => void
}) {
  return (
    <GitRefPicker.Root parentPath={parentPath} activeRef={activeRef} onSelect={onSelect}>
      <GitRefPicker.Trigger text="Pick" testId="pick" />
      <GitRefPicker.Content>
        <GitRefPicker.List />
      </GitRefPicker.Content>
    </GitRefPicker.Root>
  )
}

function row(name: string, upstream?: GitRefItem['upstream']): BranchRow {
  return {
    name,
    remotes: [],
    local: {
      ref: 'refs/heads/' + name,
      name,
      kind: 'local',
      isCurrent: name === 'main',
      isDefault: name === 'main',
      isWorktree: false,
      upstream
    }
  }
}

describe('GitRefPickerPopover', () => {
  beforeEach(() => {
    // jsdom has no layout or ResizeObserver, so stub them for Radix ScrollArea and virtualizer.
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    )
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(288)
    worktree.getCurrentBranch.mockResolvedValue({ branch: 'main' })
    worktree.listRefs.mockReset()
    worktree.getBaseDefaults.mockReset().mockResolvedValue({ startFromRemote: false, remote: null })
    worktree.setBaseDefault.mockReset().mockResolvedValue({ ok: true })
    changes.setTargetBranch.mockReset().mockImplementation(async ({ targetBranch }: { targetBranch: string }) => ({
      branch: targetBranch
    }))
  })
  afterEach(async () => {
    cleanup()
    // Let Radix restore focus while its owning document is still mounted.
    await new Promise((resolve) => setTimeout(resolve, 0))
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('shows the preloaded first page without requesting it again', async () => {
    worktree.getCachedRefs.mockResolvedValueOnce({ items: [row('cached')], totalCount: 1, currentBranch: 'main' })
    render(<SimplePicker />)
    await userEvent.click(screen.getByRole('button', { name: 'Pick' }))
    expect(await screen.findByTitle('cached')).toBeTruthy()
    expect(worktree.listRefs).not.toHaveBeenCalled()
  })

  it('appends more rows on scroll and replaces them with full-repository search results', async () => {
    const user = userEvent.setup()
    const rows = Array.from({ length: 100 }, (_, i) => row('topic-' + i))
    worktree.listRefs.mockImplementation(async ({ offset, query }) => ({
      items: query ? [row('beyond-limit')] : offset ? [row('next-page')] : rows,
      currentBranch: 'main',
      totalCount: query ? 1 : 7000
    }))
    const select = vi.fn()
    render(<SimplePicker onSelect={select} />)
    await user.click(screen.getByRole('button', { name: 'Pick' }))
    const first = await screen.findByTitle('topic-0')
    expect(screen.queryByTitle('topic-99')).toBeNull()
    expect(screen.queryByTitle('next-page')).toBeNull()
    const viewport = first.closest('[data-slot="scroll-area-viewport"]')!
    fireEvent.scroll(viewport, { target: { scrollTop: 3000 } })
    expect(await screen.findByTitle('next-page')).toBeTruthy()
    expect(screen.queryByTitle('topic-0')).toBeNull()
    fireEvent.scroll(viewport, { target: { scrollTop: 0 } })
    expect(await screen.findByTitle('topic-0')).toBeTruthy()
    await user.type(screen.getByRole('textbox'), 'beyond')
    expect(screen.queryByTitle('next-page')).toBeNull()
    await user.click(await screen.findByTitle('beyond-limit'))
    expect(select).toHaveBeenCalledWith(row('beyond-limit').local)
  })

  it('supports keyboard navigation and selection via Selector compound component', async () => {
    const user = userEvent.setup()
    worktree.listRefs.mockResolvedValue({
      items: [row('main'), row('develop'), row('release')],
      totalCount: 3,
      currentBranch: 'main'
    })
    const select = vi.fn()
    render(<SimplePicker onSelect={select} />)
    await user.click(screen.getByRole('button', { name: 'Pick' }))
    await screen.findByTitle('develop')
    const searchInput = screen.getByRole('textbox')
    fireEvent.keyDown(searchInput, { key: 'ArrowDown' })
    fireEvent.keyDown(searchInput, { key: 'Enter' })
    expect(select).toHaveBeenCalledWith(row('develop').local)
  })

  it('keeps a remote comparison target distinct from its local namesake in VcsDiffHeaderActions', async () => {
    const user = userEvent.setup()
    const branch = row('release')
    const remote: GitRefItem = {
      ...branch.local!,
      kind: 'remote',
      name: 'team/release',
      ref: 'refs/remotes/team/release'
    }
    worktree.listRefs.mockResolvedValue({
      items: [{ ...branch, remotes: [remote] }],
      totalCount: 1,
      currentBranch: 'main'
    })
    render(
      <VcsDiffHeaderActions
        scope={{ sessionId: 's1', workspaceId: 'ws-1', workspacePath: '/repo', isStreaming: false }}
        scopeDescriptor={{
          id: makeVcsTargetScopeId(remote.ref),
          kind: 'comparison',
          group: 'workspace',
          label: 'vs team/release'
        }}
        files={[]}
        selectedFile={null}
        refresh={vi.fn()}
      />
    )
    await user.click(screen.getByTestId('vcs-diff-base-ref-picker'))
    expect((await screen.findByTitle('release')).closest('[role="option"]')?.getAttribute('aria-selected')).toBe(
      'false'
    )
    await user.click(within(screen.getByRole('listbox')).getByRole('button', { name: 'team/release' }))
    await user.click(await screen.findByRole('menuitem', { name: 'team/release' }))
    await waitFor(() =>
      expect(changes.setTargetBranch).toHaveBeenCalledWith({
        workspacePath: '/repo',
        sessionId: 's1',
        targetBranch: remote.ref
      })
    )
  })

  it('clears stale search rows on a failed query and allows retry', async () => {
    const user = userEvent.setup()
    const result = { items: [row('alpha')], totalCount: 1, currentBranch: 'main' }
    worktree.listRefs
      .mockResolvedValueOnce(result)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ...result, items: [row('beta')] })
    render(<SimplePicker />)
    await user.click(screen.getByRole('button', { name: 'Pick' }))
    await screen.findByTitle('alpha')
    await user.type(screen.getByRole('textbox'), 'beta')
    expect(screen.queryByTitle('alpha')).toBeNull()
    await user.click(await screen.findByRole('button', { name: 'changes.refresh' }))
    expect(await screen.findByTitle('beta')).toBeTruthy()
  })

  it('inherits the remote-fetch preference across branch selections, persists per workspace, and closes on click', async () => {
    const user = userEvent.setup()
    const change = vi.fn()
    function Picker() {
      const [value, setValue] = useState<unknown>({ branch: 'my-work' })
      return (
        <WorktreeBaseRefPicker
          workspaceId="ws-1"
          parentPath="/repo"
          value={value}
          onChange={(next) => {
            change(next)
            setValue(next)
          }}
        />
      )
    }
    const remoteOnly: GitRefItem = {
      ref: 'refs/remotes/origin/remote-only',
      name: 'origin/remote-only',
      kind: 'remote',
      upstream: { remote: 'origin', ref: 'refs/heads/remote-only' },
      isCurrent: false,
      isDefault: false,
      isWorktree: false
    }
    worktree.listRefs.mockResolvedValue({
      items: [
        row('main', { remote: 'team', ref: 'refs/heads/release/v2' }),
        row('topic', { remote: 'origin', ref: 'refs/heads/topic' }),
        row('other'),
        { name: 'remote-only', remotes: [remoteOnly] }
      ],
      totalCount: 4,
      currentBranch: 'main'
    })
    render(<Picker />)
    await user.click(await screen.findByRole('button', { name: 'main' }))
    const toggle = await screen.findByRole('switch', { name: 'team/release/v2' })
    expect(screen.getAllByRole('switch')).toHaveLength(1)
    await user.click(toggle)
    const localMain = { branch: 'my-work', baseRef: 'refs/heads/main' }
    expect(change).toHaveBeenLastCalledWith({
      ...localMain,
      preferRemote: true,
      fetchRemote: 'team',
      fetchRef: 'refs/heads/release/v2'
    })
    expect(worktree.setBaseDefault).toHaveBeenLastCalledWith({
      workspaceId: 'ws-1',
      baseRef: 'refs/heads/main',
      fetchRemote: 'team',
      fetchRef: 'refs/heads/release/v2',
      preferRemote: true
    })

    // Selecting another branch inherits preferRemote=true in one click and closes the popover.
    await user.click(screen.getByTitle('topic'))
    expect(change).toHaveBeenLastCalledWith({
      branch: 'my-work',
      baseRef: 'refs/heads/topic',
      preferRemote: true,
      fetchRemote: 'origin',
      fetchRef: 'refs/heads/topic'
    })
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())

    // Reopen and pick a local-only branch: clears fetchRemote/fetchRef while preserving preferRemote=true.
    await user.click(screen.getByTestId('worktree-base-ref-trigger'))
    await user.click(await screen.findByTitle('other'))
    expect(change).toHaveBeenLastCalledWith({
      branch: 'my-work',
      baseRef: 'refs/heads/other',
      preferRemote: true
    })

    // Reopen and pick a remote-only branch: fetches the remote ref live because preferRemote stayed true.
    await user.click(screen.getByTestId('worktree-base-ref-trigger'))
    await user.click(await screen.findByTitle('origin/remote-only'))
    expect(change).toHaveBeenLastCalledWith({
      branch: 'my-work',
      baseRef: 'refs/remotes/origin/remote-only',
      preferRemote: true,
      fetchRemote: 'origin',
      fetchRef: 'refs/heads/remote-only'
    })

    // Toggling the switch off disables remote fetch and updates the persisted preference.
    await user.click(screen.getByTestId('worktree-base-ref-trigger'))
    const remoteToggle = await screen.findByRole('switch', { name: 'origin/remote-only' })
    expect(remoteToggle.getAttribute('aria-checked')).toBe('true')
    expect(remoteToggle.closest('[data-slot="scroll-area-viewport"]')).toBeNull()
    await user.click(remoteToggle)
    expect(change).toHaveBeenLastCalledWith({
      branch: 'my-work',
      baseRef: 'refs/remotes/origin/remote-only',
      preferRemote: false
    })
    expect(worktree.setBaseDefault).toHaveBeenLastCalledWith({
      workspaceId: 'ws-1',
      baseRef: 'refs/remotes/origin/remote-only',
      fetchRemote: undefined,
      fetchRef: undefined,
      preferRemote: false
    })
  })

  it('defaults new worktree options to the configured default/remote start without overriding explicit choices', async () => {
    const change = vi.fn()
    worktree.getBaseDefaults.mockResolvedValue({
      startFromRemote: true,
      preferRemote: true,
      baseRef: 'refs/heads/main',
      remote: { remote: 'origin', ref: 'refs/heads/main' }
    })
    const view = render(
      <WorktreeBaseRefPicker workspaceId="ws-1" parentPath="/repo" value={{ branch: 'my-work' }} onChange={change} />
    )
    await waitFor(() =>
      expect(change).toHaveBeenCalledWith({
        branch: 'my-work',
        baseRef: 'refs/heads/main',
        fetchRemote: 'origin',
        fetchRef: 'refs/heads/main',
        preferRemote: true
      })
    )
    expect(worktree.getBaseDefaults).toHaveBeenCalledWith(
      { parentPath: '/repo', workspaceId: 'ws-1' },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
    expect(worktree.setBaseDefault).not.toHaveBeenCalled()
    view.unmount()
    change.mockClear()
    worktree.getBaseDefaults.mockClear()
    render(<WorktreeBaseRefPicker parentPath="/repo" value={{ baseRef: 'refs/heads/main' }} onChange={change} />)
    await waitFor(() => expect(worktree.getBaseDefaults).not.toHaveBeenCalled())
    expect(change).not.toHaveBeenCalled()
  })

  it('exposes secondary remote-only alternatives outside comparison mode', async () => {
    const user = userEvent.setup()
    const select = vi.fn()
    const primary: GitRefItem = {
      ref: 'refs/remotes/myorigin/topic',
      name: 'myorigin/topic',
      kind: 'remote',
      upstream: { remote: 'myorigin', ref: 'refs/heads/topic' },
      isCurrent: false,
      isDefault: false,
      isWorktree: false
    }
    const secondary: GitRefItem = {
      ref: 'refs/remotes/origin/topic',
      name: 'origin/topic',
      kind: 'remote',
      upstream: { remote: 'origin', ref: 'refs/heads/topic' },
      isCurrent: false,
      isDefault: false,
      isWorktree: false
    }
    worktree.listRefs.mockResolvedValue({
      items: [{ name: 'topic', remotes: [primary, secondary] }],
      totalCount: 1,
      currentBranch: 'main'
    })
    render(<SimplePicker onSelect={select} />)
    await user.click(screen.getByRole('button', { name: 'Pick' }))
    await user.click(await screen.findByRole('button', { name: 'worktree.ref.remote' }))
    await user.click(await screen.findByRole('menuitem', { name: 'origin/topic' }))
    expect(select).toHaveBeenCalledWith(secondary)
  })

  it('ignores a delayed preload response that resolves after the user enters a search query', async () => {
    const user = userEvent.setup()
    let resolvePreload!: (value: unknown) => void
    worktree.getCachedRefs.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePreload = resolve
        })
    )
    worktree.listRefs.mockResolvedValue({
      items: [row('matched-branch')],
      totalCount: 1,
      currentBranch: 'main'
    })
    render(<SimplePicker />)
    await user.click(screen.getByRole('button', { name: 'Pick' }))
    const input = await screen.findByRole('textbox')
    await user.type(input, 'matched')
    // Clear button exposes localized clear label
    expect(screen.getByRole('button', { name: 'common.clear' })).toBeTruthy()
    // Now resolve the stale preload with an unrelated branch: it must never appear.
    resolvePreload({ items: [row('unrelated-preload')], totalCount: 1, currentBranch: 'main', shouldRevalidate: true })
    expect(await screen.findByTitle('matched-branch')).toBeTruthy()
    expect(screen.queryByTitle('unrelated-preload')).toBeNull()
  })
})
