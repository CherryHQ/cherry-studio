import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect } from 'react'
import type * as ReactI18next from 'react-i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'
import { agentWorkspaceSettingsSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import type * as CherryStudioUi from '@cherrystudio/ui'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@cherrystudio/ui'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'

const { ipcRequestMock, toastErrorMock, toastSuccessMock } = vi.hoisted(() => ({
  ipcRequestMock: vi.fn(),
  toastErrorMock: vi.fn(),
  toastSuccessMock: vi.fn()
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof CherryStudioUi>()
  return actual
})

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: ipcRequestMock }
}))

vi.mock('@renderer/services/toast', () => ({
  toast: {
    error: toastErrorMock,
    success: toastSuccessMock
  }
}))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactI18next>()
  return {
    ...actual,
    useTranslation: () => ({
      i18n: { language: 'en-US' },
      t: (key: string, options?: { name?: string; path?: string; defaultValue?: string }) => {
        const translations: Record<string, string> = {
          'agent.session.copy.workspace_path': 'Copy project path',
          'agent.session.file_manager.file_explorer': 'File Explorer',
          'agent.session.file_manager.files': 'Files',
          'agent.session.file_manager.finder': 'Finder',
          'agent.session.workdir.rename.title': 'Project settings',
          'agent.workspace.create.icon_aria': 'Select project icon',
          'agent.workspace.create.icon_reset': 'Reset icon',
          'agent.workspace.create.icon_tab_emoji': 'Emoji',
          'agent.workspace.create.icon_tab_icons': 'Icons',
          'agent.workspace.create.name_label': 'Project name',
          'agent.workspace.create.name_placeholder': 'Enter a project name',
          'agent.workspace.create.source.local_folder': 'Local folder',
          'common.cancel': 'Cancel',
          'common.copied': 'Copied',
          'common.copy_failed': 'Copy failed',
          'common.open_in': `Open in ${options?.name ?? ''}`,
          'common.required_field': 'Required field',
          'common.save': 'Save',
          'files.error.open_path': `Failed to open ${options?.path ?? ''}`
        }
        return translations[key] ?? options?.defaultValue ?? key
      }
    })
  }
})

import { WorkspaceEditDialog } from '../WorkspaceEditDialog'

beforeAll(() => {
  HTMLElement.prototype.scrollIntoView = () => {}
})

describe('WorkspaceEditDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ipcRequestMock.mockResolvedValue(undefined)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('keeps the official settings select inside the dialog focus boundary and plugin CSS scope', async ({
    onTestFinished
  }) => {
    const user = userEvent.setup()
    const pluginId = 'cherry.review'
    const portal = document.createElement('div')
    portal.dataset.cherryPlugin = pluginId
    document.body.append(portal)
    onTestFinished(() => portal.remove())
    function Settings() {
      return (
        <Select defaultValue="current">
          <SelectTrigger aria-label="Default mode">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="current">Current checkout</SelectItem>
            <SelectItem value="worktree">Worktree</SelectItem>
          </SelectContent>
        </Select>
      )
    }
    vi.spyOn(uiPluginRegistry, 'getExtensions').mockReturnValue([
      { pluginId, portal, contribution: { id: 'review', component: Settings } }
    ])

    render(
      <WorkspaceEditDialog
        open
        initialName="Project"
        initialIcon={null}
        workspaceId="project"
        workspacePath="/repo"
        onOpenChange={vi.fn()}
        onSubmit={vi.fn()}
      />
    )

    const dialog = screen.getByRole('dialog')
    const trigger = screen.getByRole('combobox', { name: 'Default mode' })
    expect(trigger.closest('[data-cherry-plugin]')).toHaveAttribute('data-cherry-plugin', pluginId)
    trigger.focus()
    await user.keyboard('{Enter}')
    const option = await screen.findByRole('option', { name: 'Worktree' })
    expect(dialog).toContainElement(option)
    expect(option.closest('[data-cherry-plugin]')).toHaveAttribute('data-cherry-plugin', pluginId)
    await user.keyboard('{End}')
    await waitFor(() => expect(option).toHaveFocus())
    await user.keyboard('{Enter}')
    expect(trigger).toHaveTextContent('Worktree')
    expect(trigger).toHaveFocus()
  })

  it('allows a plugin-only change to be saved and keeps the dialog open for a failed save', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    let attempts = 0
    const registration = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.settings',
        setup(ctx) {
          ctx.slots.register(agentWorkspaceSettingsSlot, {
            id: 'settings',
            component: function Settings({ registerSave }) {
              useEffect(() => registerSave?.(async () => ++attempts > 1), [registerSave])
              return null
            }
          })
        }
      })
    )
    try {
      render(
        <WorkspaceEditDialog
          open
          initialName="Project"
          initialIcon={null}
          workspaceId="project"
          workspacePath="/repo"
          onOpenChange={onOpenChange}
          onSubmit={vi.fn()}
        />
      )
      const save = screen.getByRole('button', { name: 'Save' })
      expect(save).toBeEnabled()
      await user.click(save)
      expect(onOpenChange).not.toHaveBeenCalled()
      await user.click(save)
      expect(onOpenChange).toHaveBeenCalledWith(false)
    } finally {
      cleanup()
      registration.dispose()
    }
  })

  it('disables Save until dirty and shows required error when submitting a blank name', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    const onOpenChange = vi.fn()

    render(
      <WorkspaceEditDialog
        open
        initialName="Cherry Studio"
        initialIcon={null}
        workspacePath="/Users/jd/cherry-studio"
        onOpenChange={onOpenChange}
        onSubmit={onSubmit}
      />
    )

    const saveButton = screen.getByRole('button', { name: 'Save' })
    const nameInput = screen.getByLabelText('Project name')

    expect(saveButton).toBeDisabled()
    expect(nameInput).toHaveValue('Cherry Studio')

    await user.clear(nameInput)
    expect(saveButton).toBeDisabled()

    fireEvent.keyDown(nameInput, { key: 'Enter' })
    expect(screen.getByText('Required field')).toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('submits a minimal name-only patch and closes when saved', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockResolvedValue(true)
    const onOpenChange = vi.fn()

    render(
      <WorkspaceEditDialog
        open
        initialName="Cherry Studio"
        initialIcon="lucide:code"
        workspacePath="/Users/jd/cherry-studio"
        onOpenChange={onOpenChange}
        onSubmit={onSubmit}
      />
    )

    const nameInput = screen.getByLabelText('Project name')
    await user.clear(nameInput)
    await user.type(nameInput, '  Cherry App  ')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ name: 'Cherry App' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('submits icon-only changes and supports resetting back to the default folder icon', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockResolvedValue(true)
    const onOpenChange = vi.fn()

    const { rerender } = render(
      <WorkspaceEditDialog
        open
        initialName="Cherry Studio"
        initialIcon={null}
        workspacePath="/Users/jd/cherry-studio"
        onOpenChange={onOpenChange}
        onSubmit={onSubmit}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Select project icon' }))
    await user.click(await screen.findByRole('radio', { name: 'rocket' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ icon: 'lucide:rocket' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)

    onSubmit.mockClear()
    onOpenChange.mockClear()

    rerender(
      <WorkspaceEditDialog
        open
        initialName="Cherry Studio"
        initialIcon="lucide:rocket"
        workspacePath="/Users/jd/cherry-studio"
        onOpenChange={onOpenChange}
        onSubmit={onSubmit}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Select project icon' }))
    await user.click(await screen.findByRole('radio', { name: 'folder' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ icon: null }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('copies the local path and opens the folder via onOpenPath or IPC fallback', async () => {
    const user = userEvent.setup()
    const writeTextSpy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
    const onOpenPath = vi.fn()

    const { rerender } = render(
      <WorkspaceEditDialog
        open
        initialName="Cherry Studio"
        initialIcon={null}
        workspacePath="/Users/jd/cherry-studio"
        onOpenChange={vi.fn()}
        onSubmit={vi.fn()}
        onOpenPath={onOpenPath}
      />
    )

    expect(screen.getByText('/Users/jd/cherry-studio')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Copy project path' }))
    await waitFor(() => expect(writeTextSpy).toHaveBeenCalledWith('/Users/jd/cherry-studio'))
    expect(toastSuccessMock).toHaveBeenCalledWith('Copied')

    const openButton = screen.getByRole('button', { name: /^Open in / })
    await user.click(openButton)
    expect(onOpenPath).toHaveBeenCalledWith('/Users/jd/cherry-studio')
    expect(ipcRequestMock).not.toHaveBeenCalled()

    rerender(
      <WorkspaceEditDialog
        open
        initialName="Cherry Studio"
        initialIcon={null}
        workspacePath="/Users/jd/cherry-studio"
        onOpenChange={vi.fn()}
        onSubmit={vi.fn()}
      />
    )

    await user.click(screen.getByRole('button', { name: /^Open in / }))
    expect(ipcRequestMock).toHaveBeenCalledWith('system.shell.open_path', '/Users/jd/cherry-studio')
  })

  it('keeps the dialog open when onSubmit returns false', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockResolvedValue(false)
    const onOpenChange = vi.fn()

    render(
      <WorkspaceEditDialog
        open
        initialName="Cherry Studio"
        initialIcon={null}
        workspacePath="/Users/jd/cherry-studio"
        onOpenChange={onOpenChange}
        onSubmit={onSubmit}
      />
    )

    const nameInput = screen.getByLabelText('Project name')
    await user.clear(nameInput)
    await user.type(nameInput, 'Renamed')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ name: 'Renamed' }))
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })
})
