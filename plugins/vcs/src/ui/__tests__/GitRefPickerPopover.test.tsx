// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { BranchRow, GitRefItem } from '../../server/rpcContract'
import { GitRefPickerPopover } from '../GitRefPickerPopover'
import { WorktreeBaseRefPicker } from '../WorktreeBaseRefPicker'

const worktree = {
  getCachedRefs: vi.fn().mockResolvedValue(null),
  getCurrentBranch: vi.fn(),
  listRefs: vi.fn(),
  getBaseDefaults: vi.fn()
}
const rpc = { worktree }
vi.mock('@cherrystudio/plugin-sdk/ui', () => ({
  usePluginRpcClient: () => rpc,
  usePluginTranslation: () => ({ t: (key: string, vars?: { ref: string }) => vars?.ref ?? key })
}))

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
    // jsdom has no layout, so give the virtualizer the popover viewport height.
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(288)
    worktree.getCurrentBranch.mockResolvedValue({ branch: 'main' })
    worktree.listRefs.mockReset()
    worktree.getBaseDefaults.mockReset().mockResolvedValue({ startFromRemote: false, remote: null })
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('shows the preloaded first page without requesting it again', async () => {
    worktree.getCachedRefs.mockResolvedValueOnce({ items: [row('cached')], totalCount: 1, currentBranch: 'main' })
    render(<GitRefPickerPopover parentPath="/repo" triggerText="Pick" triggerTestId="pick" onSelect={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: 'Pick' }))
    expect(await screen.findByTitle('cached')).toBeTruthy()
    expect(worktree.listRefs).not.toHaveBeenCalled()
  })

  it('appends more rows on scroll and replaces them with full-repository search results', async () => {
    const user = userEvent.setup()
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    )
    const rows = Array.from({ length: 100 }, (_, i) => row('topic-' + i))
    worktree.listRefs.mockImplementation(async ({ offset, query }) => ({
      items: query ? [row('beyond-limit')] : offset ? [row('next-page')] : rows,
      currentBranch: 'main',
      totalCount: query ? 1 : 7000
    }))
    const select = vi.fn()
    render(<GitRefPickerPopover parentPath="/repo" triggerText="Pick" triggerTestId="pick" onSelect={select} />)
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

  it('keeps a remote comparison target distinct from its local namesake', async () => {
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
    const select = vi.fn()
    render(
      <GitRefPickerPopover
        compare
        activeRef={remote.ref}
        parentPath="/repo"
        triggerText="Pick"
        triggerTestId="pick"
        onSelect={select}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Pick' }))
    expect((await screen.findByTitle('release')).getAttribute('aria-pressed')).toBe('false')
    await user.click(screen.getByRole('button', { name: 'team/release' }))
    await user.click(await screen.findByRole('menuitem', { name: 'team/release' }))
    expect(select).toHaveBeenCalledWith(remote)
  })

  it('clears stale search rows on a failed query and allows retry', async () => {
    const user = userEvent.setup()
    const result = { items: [row('alpha')], totalCount: 1, currentBranch: 'main' }
    worktree.listRefs
      .mockResolvedValueOnce(result)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ...result, items: [row('beta')] })
    render(<GitRefPickerPopover parentPath="/repo" triggerText="Pick" triggerTestId="pick" onSelect={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'Pick' }))
    await screen.findByTitle('alpha')
    await user.type(screen.getByRole('textbox'), 'beta')
    expect(screen.queryByTitle('alpha')).toBeNull()
    await user.click(await screen.findByRole('button', { name: 'changes.refresh' }))
    expect(await screen.findByTitle('beta')).toBeTruthy()
  })

  it('uses the actual tracked remote only when enabled and clears the fetch on local selection', async () => {
    const user = userEvent.setup()
    const change = vi.fn()
    function Picker() {
      const [value, setValue] = useState<unknown>({ branch: 'my-work' })
      return (
        <WorktreeBaseRefPicker
          parentPath="/repo"
          value={value}
          onChange={(next) => {
            change(next)
            setValue(next)
          }}
        />
      )
    }
    worktree.listRefs.mockResolvedValue({
      items: [
        row('main', { remote: 'team', ref: 'refs/heads/release/v2' }),
        row('topic', { remote: 'origin', ref: 'refs/heads/topic' }),
        row('other')
      ],
      totalCount: 3,
      currentBranch: 'main'
    })
    render(<Picker />)
    await user.click(await screen.findByRole('button', { name: 'main' }))
    const toggle = await screen.findByRole('switch', { name: 'team/release/v2' })
    expect(screen.getAllByRole('switch')).toHaveLength(1)
    await user.click(toggle)
    const local = { branch: 'my-work', baseRef: 'refs/heads/main' }
    expect(change).toHaveBeenLastCalledWith({ ...local, fetchRemote: 'team', fetchRef: 'refs/heads/release/v2' })
    await user.click(toggle)
    expect(change).toHaveBeenLastCalledWith(local)
    await user.click(toggle)
    await user.click(screen.getByTitle('topic'))
    const nextToggle = await screen.findByRole('switch', { name: 'origin/topic' })
    expect(nextToggle.getAttribute('aria-checked')).toBe('false')
    expect(nextToggle.closest('[data-slot="scroll-area-viewport"]')).toBeNull()
    await user.click(nextToggle)
    expect(change).toHaveBeenLastCalledWith({
      ...local,
      baseRef: 'refs/heads/topic',
      fetchRemote: 'origin',
      fetchRef: 'refs/heads/topic'
    })
    await user.click(screen.getByTitle('other'))
    await waitFor(() => expect(change).toHaveBeenLastCalledWith({ ...local, baseRef: 'refs/heads/other' }))
  })

  it('defaults new worktree options to the configured remote start without overriding explicit choices', async () => {
    const change = vi.fn()
    worktree.getBaseDefaults.mockResolvedValue({
      startFromRemote: true,
      remote: { remote: 'origin', ref: 'refs/heads/release' }
    })
    const view = render(<WorktreeBaseRefPicker parentPath="/repo" value={{ branch: 'my-work' }} onChange={change} />)
    await waitFor(() =>
      expect(change).toHaveBeenCalledWith({
        branch: 'my-work',
        fetchRemote: 'origin',
        fetchRef: 'refs/heads/release'
      })
    )
    view.unmount()
    change.mockClear()
    worktree.getBaseDefaults.mockClear()
    render(<WorktreeBaseRefPicker parentPath="/repo" value={{ baseRef: 'refs/heads/main' }} onChange={change} />)
    await waitFor(() => expect(worktree.getBaseDefaults).not.toHaveBeenCalled())
    expect(change).not.toHaveBeenCalled()
  })
})
