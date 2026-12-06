import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CommandContextKeyProvider } from '@renderer/components/command/CommandContextKeyProvider'
import { CommandProvider } from '@renderer/components/command/CommandProvider'
import { useCommandHandler } from '@renderer/hooks/command'

import { AgentWorkspaceOpenShortcut } from '../AgentWorkspaceOpenShortcut'

vi.unmock('@cherrystudio/ui')

const state = vi.hoisted(() => ({
  active: true,
  selectedTarget: { id: 'vscode' },
  openTarget: vi.fn(),
  openFile: vi.fn(),
  print: vi.fn()
}))
vi.mock('@renderer/hooks/tab', () => ({ useIsActiveTab: () => state.active }))
vi.mock('@renderer/hooks/useExternalOpenTargets', () => ({ usePreferredExternalOpenTarget: () => state }))

function PrintTarget() {
  useCommandHandler('app.print', state.print)
  return <button type="button">Document</button>
}

function mount(workspacePath = '/workspace') {
  const tree = () => (
    <CommandContextKeyProvider>
      <CommandProvider>
        <PrintTarget />
        <AgentWorkspaceOpenShortcut workspacePath={workspacePath} onOpenFile={state.openFile} />
      </CommandProvider>
    </CommandContextKeyProvider>
  )
  const view = render(tree())
  return { user: userEvent.setup(), refresh: () => view.rerender(tree()) }
}

describe('AgentWorkspaceOpenShortcut', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    )
    HTMLElement.prototype.scrollIntoView = vi.fn()
    state.active = true
    state.selectedTarget = { id: 'vscode' }
    state.openTarget.mockReset()
    state.openFile.mockReset()
    state.print.mockReset()
    MockUsePreferenceUtils.resetMocks()
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('opens the latest selected default without requiring a visible card', async () => {
    const { user, refresh } = mount()
    await user.keyboard('{Control>}o{/Control}')
    expect(state.openTarget.mock.calls).toEqual([[{ id: 'vscode' }]])
    state.selectedTarget = { id: 'finder' }
    refresh()
    await user.keyboard('{Control>}o{/Control}')
    expect(state.openTarget.mock.calls).toEqual([[{ id: 'vscode' }], [{ id: 'finder' }]])
  })

  it('opens a workspace file by keyboard using its relative path', async () => {
    const search = vi.fn(async (_workspace, options) =>
      options.searchPattern === 'utils' ? ['/workspace/src/utils/format.ts', '/outside/src/utils/hidden.ts'] : []
    )
    vi.stubGlobal('api', { file: { listDirectory: search } })
    const { user } = mount()
    await user.keyboard('{Control>}p{/Control}')
    const input = await screen.findByRole('combobox')
    await user.type(input, 'utils')
    expect(await screen.findByRole('option', { name: 'src/utils/format.ts' })).toBeTruthy()
    expect(search).toHaveBeenCalledWith('/workspace', expect.objectContaining({ searchPattern: 'utils', maxDepth: 0 }))
    expect(screen.queryByText(/hidden.ts/)).toBeNull()
    await user.keyboard('{Enter}')
    expect(state.openFile).toHaveBeenCalledWith('src/utils/format.ts')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('opens a file from a Windows drive-root workspace and excludes other drives', async () => {
    const listDirectory = vi.fn().mockResolvedValue(['D:/notes.txt', 'E:/outside.txt'])
    vi.stubGlobal('api', { file: { listDirectory } })
    const { user } = mount('D:\\')
    await user.keyboard('{Control>}p{/Control}')
    expect(await screen.findByRole('option', { name: 'notes.txt' })).toBeTruthy()
    expect(screen.queryByRole('option', { name: /outside/ })).toBeNull()
    await user.keyboard('{Enter}')
    expect(state.openFile).toHaveBeenCalledWith('notes.txt')
  })

  it('honors a rebound Quick Open shortcut in the active workspace', async () => {
    MockUsePreferenceUtils.setPreferenceValue('shortcut.agent.workspace.quick_open', {
      binding: ['CommandOrControl', 'J'],
      enabled: true
    })
    vi.stubGlobal('api', { file: { listDirectory: vi.fn().mockResolvedValue([]) } })
    const { user } = mount()
    await user.keyboard('{Control>}p{/Control}')
    expect(screen.queryByRole('dialog')).toBeNull()
    const opener = screen.getByRole('button', { name: 'Document' })
    await user.click(opener)
    await user.keyboard('{Control>}j{/Control}')
    expect(await screen.findByRole('dialog')).toBeTruthy()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(opener))
  })

  it('leaves Ctrl+P available for Print outside the active workspace', async () => {
    state.active = false
    const { user } = mount()
    await user.keyboard('{Control>}p{/Control}')
    expect(state.print).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('uses a customized binding instead of the default', async () => {
    MockUsePreferenceUtils.setPreferenceValue('shortcut.agent.workspace.open', {
      binding: ['CommandOrControl', 'L'],
      enabled: true
    })
    const { user } = mount()
    await user.keyboard('{Control>}o{/Control}')
    expect(state.openTarget).not.toHaveBeenCalled()
    await user.keyboard('{Control>}l{/Control}')
    expect(state.openTarget.mock.calls).toEqual([[{ id: 'vscode' }]])
  })

  it.each(['background', 'disabled'])('does not launch an application when %s', async (mode) => {
    state.active = mode !== 'background'
    if (mode === 'disabled') {
      MockUsePreferenceUtils.setPreferenceValue('shortcut.agent.workspace.open', {
        binding: ['CommandOrControl', 'O'],
        enabled: false
      })
    }
    const { user } = mount()
    await user.keyboard('{Control>}o{/Control}')
    expect(state.openTarget).not.toHaveBeenCalled()
  })
})
