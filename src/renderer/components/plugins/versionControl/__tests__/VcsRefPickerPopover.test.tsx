// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { BranchRow, VcsRefItem } from '@cherrystudio/protocol/domain/version-control'
import { DataApiSwrProvider } from '@renderer/components/DataApiSwrProvider'
import { KeepAliveActivity } from '@renderer/components/layout/KeepAliveActivity'

import { VcsDiffHeaderActions } from '../VcsDiffHeaderActions'
import { VcsRefPicker } from '../VcsRefPickerPopover'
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
const rpc = { refs: worktree, changes }
vi.unmock('@cherrystudio/ui')

vi.mock('@renderer/hooks/plugins/pluginScope', () => ({
  useWindow: () => ({ notify: vi.fn(), openExternalUrl: vi.fn(async () => {}) }),
  usePluginEventSubscriber: () => vi.fn(),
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
  onSelect?: (item: VcsRefItem) => void
}) {
  return (
    <VcsRefPicker.Root parentPath={parentPath} activeRef={activeRef} onSelect={onSelect}>
      <VcsRefPicker.Trigger text="Pick" testId="pick" />
      <VcsRefPicker.Content>
        <VcsRefPicker.List />
      </VcsRefPicker.Content>
    </VcsRefPicker.Root>
  )
}

function row(name: string, upstream?: string): BranchRow {
  const ref = 'ref:' + name
  return {
    name,
    remotes: [],
    local: {
      name,
      ref,
      kind: 'local',
      isCurrent: name === 'main',
      isDefault: name === 'main',
      isWorktree: false,
      remote: upstream ? { name: upstream, hint: upstream } : undefined,
      base: { ref, label: name, preferRemote: false, usingRemote: false, options: { choice: name } },
      preferredBase: {
        ref,
        label: upstream ?? name,
        preferRemote: true,
        usingRemote: !!upstream,
        options: { choice: upstream ?? name, prefer: true }
      }
    }
  }
}

describe('VcsRefPickerPopover', () => {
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
    worktree.getBaseDefaults
      .mockReset()
      .mockResolvedValue({ preferRemote: false, usingRemote: false, retained: { branch: 'my-work' }, persist: true })
    worktree.setBaseDefault.mockReset().mockResolvedValue({ ok: true })
    changes.setTargetBranch.mockReset().mockImplementation(async ({ targetBranch }: { targetBranch: string }) => ({
      branch: targetBranch,
      label: targetBranch
    }))
  })
  afterEach(async () => {
    cleanup()
    // Let Radix restore focus while its owning document is still mounted.
    await new Promise((resolve) => setTimeout(resolve, 0))
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('can open the branch picker after its tab is hidden and restored', async () => {
    const tab = (mode: 'visible' | 'hidden') => (
      <DataApiSwrProvider>
        <KeepAliveActivity mode={mode}>
          <SimplePicker />
        </KeepAliveActivity>
      </DataApiSwrProvider>
    )
    const { rerender } = render(tab('visible'))
    rerender(tab('hidden'))
    rerender(tab('visible'))
    worktree.listRefs.mockResolvedValueOnce({ items: [row('topic')], totalCount: 1, currentBranch: 'topic' })
    await userEvent.click(screen.getByRole('button', { name: 'Pick' }))
    expect(await screen.findByTitle('topic')).toBeVisible()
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
    const remote: VcsRefItem = {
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
          id: 'opaque-comparison',
          comparisonRef: { value: remote.ref, label: remote.name },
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
    const remoteOnly: VcsRefItem = {
      ...row('remote-only', 'origin/remote-only').local!,
      name: 'origin/remote-only',
      kind: 'remote',
      remoteName: 'origin'
    }
    worktree.listRefs.mockResolvedValue({
      items: [
        row('main', 'team/release/v2'),
        row('topic', 'origin/topic'),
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
    expect(change).toHaveBeenLastCalledWith({ branch: 'my-work', choice: 'team/release/v2', prefer: true })
    expect(worktree.setBaseDefault).toHaveBeenLastCalledWith({
      workspaceId: 'ws-1',
      options: { choice: 'team/release/v2', prefer: true }
    })

    // Selecting another branch inherits preferRemote=true in one click and closes the popover.
    await user.click(screen.getByTitle('topic'))
    expect(change).toHaveBeenLastCalledWith({ branch: 'my-work', choice: 'origin/topic', prefer: true })
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())

    await user.click(screen.getByTestId('worktree-base-ref-trigger'))
    await user.click(await screen.findByTitle('other'))
    expect(change).toHaveBeenLastCalledWith({ branch: 'my-work', choice: 'other', prefer: true })

    await user.click(screen.getByTestId('worktree-base-ref-trigger'))
    await user.click(await screen.findByTitle('origin/remote-only'))
    expect(change).toHaveBeenLastCalledWith({ branch: 'my-work', choice: 'origin/remote-only', prefer: true })

    // Toggling the switch off disables remote fetch and updates the persisted preference.
    await user.click(screen.getByTestId('worktree-base-ref-trigger'))
    const remoteToggle = await screen.findByRole('switch', { name: 'origin/remote-only' })
    expect(remoteToggle.getAttribute('aria-checked')).toBe('true')
    expect(remoteToggle.closest('[data-slot="scroll-area-viewport"]')).toBeNull()
    await user.click(remoteToggle)
    expect(change).toHaveBeenLastCalledWith({ branch: 'my-work', choice: 'remote-only' })
    expect(worktree.setBaseDefault).toHaveBeenLastCalledWith({
      workspaceId: 'ws-1',
      options: { choice: 'remote-only' }
    })
  })

  it('applies a package default once and ignores a late result after the parent supplies an explicit choice', async () => {
    const change = vi.fn()
    const defaults = {
      ...row('main', 'origin/main').local!.preferredBase,
      retained: { branch: 'my-work' },
      defaulted: true,
      persist: true
    }
    worktree.getBaseDefaults.mockResolvedValueOnce(defaults)
    const view = render(
      <WorktreeBaseRefPicker workspaceId="ws-1" parentPath="/repo" value={{ branch: 'my-work' }} onChange={change} />
    )
    await waitFor(() => expect(change).toHaveBeenCalledWith({ branch: 'my-work', choice: 'origin/main', prefer: true }))
    expect(worktree.setBaseDefault).not.toHaveBeenCalled()
    let resolve!: (result: typeof defaults) => void
    worktree.getBaseDefaults
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolve = r
          })
      )
      .mockResolvedValueOnce({ ...row('chosen').local!.base, persist: true, retained: {} })
    view.rerender(<WorktreeBaseRefPicker workspaceId="ws-1" parentPath="/repo" value={{}} onChange={change} />)
    expect(screen.queryByRole('button', { name: 'origin/main' })).toBeNull()
    expect(screen.getByTestId('worktree-base-ref-trigger').hasAttribute('disabled')).toBe(true)
    view.rerender(
      <WorktreeBaseRefPicker workspaceId="ws-1" parentPath="/repo" value={{ choice: 'chosen' }} onChange={change} />
    )
    await screen.findByRole('button', { name: 'chosen' })
    resolve(defaults)
    await waitFor(() => expect(screen.getByTestId('worktree-base-ref-trigger').textContent).toBe('chosen'))
    expect(change).toHaveBeenCalledTimes(1)
  })

  it('lets the user retry a failed base read without applying a choice on their behalf', async () => {
    const change = vi.fn()
    worktree.getBaseDefaults
      .mockRejectedValueOnce(new Error('interrupted'))
      .mockResolvedValueOnce({ ...row('release').local!.base, retained: {}, persist: true })
    render(
      <WorktreeBaseRefPicker workspaceId="ws-1" parentPath="/repo" value={{ choice: 'release' }} onChange={change} />
    )
    await userEvent.click(await screen.findByRole('button', { name: 'changes.refresh' }))
    expect((await screen.findByRole('button', { name: 'release' })).hasAttribute('disabled')).toBe(false)
    expect(change).not.toHaveBeenCalled()
    expect(worktree.setBaseDefault).not.toHaveBeenCalled()
  })

  it('exposes secondary remote-only alternatives outside comparison mode', async () => {
    const user = userEvent.setup()
    const select = vi.fn()
    const primary: VcsRefItem = {
      ref: 'refs/remotes/myorigin/topic',
      name: 'myorigin/topic',
      kind: 'remote',
      remoteName: 'myorigin',
      base: row('topic').local!.base,
      preferredBase: row('topic').local!.preferredBase,
      isCurrent: false,
      isDefault: false,
      isWorktree: false
    }
    const secondary: VcsRefItem = {
      ref: 'refs/remotes/origin/topic',
      name: 'origin/topic',
      kind: 'remote',
      remoteName: 'origin',
      base: row('topic').local!.base,
      preferredBase: row('topic').local!.preferredBase,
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
