import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { useEffect } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'
import { agentWorkspaceSettingsSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { WORKSPACE_ICON_MAX_IMAGE_BYTES } from '@shared/utils/workspaceIcon'

const { ipcRequestMock, createPreview } = vi.hoisted(() => ({
  createPreview: vi.fn<(file: File) => Promise<string>>(),
  ipcRequestMock: vi.fn()
}))

vi.unmock('@cherrystudio/ui')

vi.mock('@renderer/components/resourceCatalog/workspaceIconPreview', () => ({
  createWorkspaceIconPreview: createPreview
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: ipcRequestMock, on: () => () => {} }
}))

import { WorkspaceEditDialog, type WorkspaceEditDialogProps } from '../WorkspaceEditDialog'

const savedThumbnail = 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=='
const draftThumbnail = 'data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA'
const saved = {
  workspaceId: 'project',
  status: 'found',
  source: 'build/icon.png',
  thumbnail: savedThumbnail,
  revision: 1
}
const detected = { status: 'found', source: 'app.png', thumbnail: draftThumbnail }
const button = (name: string) => screen.getByRole('button', { name })
const trigger = () => button('Select project icon')
const automatic = () => screen.getByRole('switch', { name: 'Automatically detect the project icon' })
const refresh = () => button('Automatically detect the icon again')
const png = (name: string) => new File(['image'], name, { type: 'image/png' })

function imageInput() {
  const panel = screen.getByRole('tabpanel', { name: 'Project files' })
  // The native file input is intentionally hidden behind the accessible chooser button.
  const input = panel.querySelector<HTMLInputElement>('input[type="file"]')
  if (!input) throw new Error('File chooser unavailable')
  return input
}

function expectThumbnail(container: HTMLElement, src: string) {
  const image = within(container).getByAltText('')
  expect(image).toBeVisible()
  expect(image).toHaveAttribute('src', src)
}

function renderEditor(overrides: Partial<WorkspaceEditDialogProps> = {}, user = userEvent.setup()) {
  const onSubmit = vi.fn()
  const onOpenChange = vi.fn()
  const props = {
    open: true,
    initialName: 'App',
    initialIcon: null,
    workspaceId: 'project',
    workspacePath: '/project',
    ...overrides,
    onSubmit,
    onOpenChange
  }
  const { rerender } = render(<WorkspaceEditDialog {...props} />)
  const update = (next: Partial<WorkspaceEditDialogProps>) => rerender(<WorkspaceEditDialog {...props} {...next} />)
  async function openFiles() {
    await user.click(trigger())
    await user.click(await screen.findByRole('tab', { name: 'Project files' }))
    return screen.getByRole('tabpanel', { name: 'Project files' })
  }
  return { user, openFiles, onSubmit, onOpenChange, update }
}

beforeAll(() => {
  HTMLElement.prototype.scrollIntoView = () => {}
})

describe('WorkspaceEditDialog', () => {
  const originalApi = window.api
  const query = vi.fn()
  const detect = vi.fn()
  const canPin = vi.fn()
  const cancel = vi.fn()
  const refreshSaved = vi.fn()

  beforeEach(async () => {
    await i18n.changeLanguage('en-US')
    vi.clearAllMocks()
    query.mockReset().mockResolvedValue([saved])
    detect.mockReset().mockResolvedValue(detected)
    canPin.mockReset().mockResolvedValue(true)
    refreshSaved.mockReset().mockResolvedValue({ workspaceId: 'project', revision: 2, status: 'scanning' })
    ipcRequestMock.mockImplementation(async (route, input) => {
      if (route === 'ai.agent.workspace.icon.query') return query()
      if (route === 'ai.agent.workspace.icon.preview') return detect(input)
      if (route === 'ai.agent.workspace.icon.cancel_preview') return cancel(input.requestId)
      if (route === 'ai.agent.workspace.icon.can_pin') return canPin(input)
      if (route === 'ai.agent.workspace.icon.matches_pin') return input.icon === 'project:build/icon.png'
      if (route === 'ai.agent.workspace.icon.refresh') return refreshSaved(input)
    })
    createPreview.mockReset().mockResolvedValue(draftThumbnail)
    const getPathForFile = vi.fn((file: File) => `/project/${file.name}`)
    vi.stubGlobal('api', { ...originalApi, file: { ...originalApi.file, getPathForFile } })
  })

  afterEach(() => {
    cleanup()
    vi.stubGlobal('api', originalApi)
    vi.restoreAllMocks()
  })

  it('follows the saved icon from another window without losing an unsaved name or icon', async () => {
    const { user, update, onSubmit } = renderEditor({ initialIcon: 'lucide:folder' })
    const name = screen.getByLabelText('Project name')
    await user.type(name, ' local')
    update({ initialIcon: 'emoji:🍎' })
    expect(name).toHaveValue('App local')
    expect(trigger()).toHaveTextContent('🍎')
    await user.click(trigger())
    await user.click(screen.getByRole('tab', { name: 'Icons' }))
    await user.click(screen.getByRole('radio', { name: 'code' }))
    update({ initialIcon: 'emoji:🍋' })
    await user.click(button('Save'))
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ name: 'App local', icon: 'lucide:code' })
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

  it('saves only the chosen icon, including an explicit folder', async () => {
    const { user, update, onSubmit, onOpenChange } = renderEditor({ workspaceId: undefined })
    await user.click(trigger())
    await user.click(await screen.findByRole('tab', { name: 'Icons' }))
    await user.click(screen.getByRole('radio', { name: 'rocket' }))
    await user.click(button('Save'))
    expect(onSubmit).toHaveBeenCalledWith({ icon: 'lucide:rocket' })
    expect(onOpenChange).toHaveBeenCalledWith(false)

    update({ initialIcon: 'lucide:rocket' })
    await user.click(trigger())
    await user.click(await screen.findByRole('radio', { name: 'Folder' }))
    await user.click(button('Save'))
    expect(onSubmit).toHaveBeenLastCalledWith({ icon: 'lucide:folder' })
  })

  it('selects a fixed folder by keyboard without treating automatic as a folder choice', async () => {
    const { user, openFiles, onSubmit } = renderEditor()
    await openFiles()
    expect(automatic()).toBeChecked()
    await user.click(screen.getByRole('tab', { name: 'Icons' }))
    const icons = within(screen.getByRole('radiogroup', { name: 'Icons' }))
    const folder = icons.getByRole('radio', { name: 'Folder' })
    expect(folder).not.toBeChecked()
    folder.focus()
    await user.keyboard('{ArrowRight}')
    expect(icons.getByRole('radio', { checked: true })).toHaveFocus()
    expect(folder).not.toHaveFocus()
    await user.keyboard('{ArrowLeft}{Enter}')
    await user.click(button('Save'))
    expect(onSubmit).toHaveBeenCalledWith({ icon: 'lucide:folder' })
  })

  it('previews automatic detection immediately after switching from a fixed folder and saves null', async () => {
    const { user, openFiles, onSubmit } = renderEditor({ initialIcon: 'lucide:folder' })
    const panel = await openFiles()
    expect(button('Save')).toBeDisabled()
    await user.click(automatic())
    expect(await screen.findByText(detected.source)).toBeVisible()
    expectThumbnail(panel, draftThumbnail)
    expectThumbnail(trigger(), draftThumbnail)
    expect(detect).toHaveBeenCalledWith({ workspaceId: 'project', requestId: expect.any(String) })
    expect(onSubmit).not.toHaveBeenCalled()
    await user.click(button('Save'))
    expect(onSubmit).toHaveBeenCalledWith({ icon: null })
  })

  it.each(['automatic', 'replacement'])(
    'retains the %s draft across picker close but drops it on cancel',
    async (mode) => {
      query.mockResolvedValue([{ ...saved, pinned: true }])
      const { user, openFiles, onSubmit, onOpenChange, update } = renderEditor({
        initialIcon: 'project'
      })
      const panel = await openFiles()
      await waitFor(() => expectThumbnail(panel, savedThumbnail))
      if (mode === 'automatic') await user.click(automatic())
      else await user.upload(imageInput(), png('new.png'))
      await waitFor(() => expectThumbnail(panel, draftThumbnail))
      await user.click(screen.getByLabelText('Project name'))
      await waitFor(() => expect(panel).not.toBeInTheDocument())
      expectThumbnail(trigger(), draftThumbnail)
      if (mode === 'automatic') {
        await openFiles()
        expect(await screen.findByText(detected.source)).toBeVisible()
        detect.mockResolvedValueOnce({ status: 'missing' })
        await user.click(refresh())
        expect(within(trigger()).queryByAltText('')).not.toBeInTheDocument()
        expect(screen.queryByText(detected.source)).not.toBeInTheDocument()
      }
      expect(refreshSaved).not.toHaveBeenCalled()
      await user.click(button('Cancel'))
      expect(onOpenChange).toHaveBeenCalledWith(false)
      expect(onSubmit).not.toHaveBeenCalled()
      update({ open: false })
      update({ open: true })
      const restored = await openFiles()
      await waitFor(() => expectThumbnail(restored, savedThumbnail))
      expect(within(restored).getByText(saved.source)).toBeVisible()
      expect(automatic()).not.toBeChecked()
      expect(button('Save')).toBeDisabled()
    }
  )

  it('ignores a stale automatic preview after rapid toggles or a new file choice', async () => {
    const { user, openFiles, onSubmit } = renderEditor({ initialIcon: 'lucide:folder' })
    const first = Promise.withResolvers<unknown>()
    const second = Promise.withResolvers<unknown>()
    detect.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    await openFiles()
    const toggle = automatic()
    await user.click(toggle)
    await user.click(toggle)
    await user.click(toggle)
    const [[pending], [next]] = detect.mock.calls
    expect(cancel).toHaveBeenCalledWith(pending.requestId)
    expect(next.requestId).not.toBe(pending.requestId)
    await act(async () => first.resolve(saved))
    expect(screen.queryByText(saved.source)).not.toBeInTheDocument()

    await user.upload(imageInput(), png('new.png'))
    expect(await screen.findByText('new.png')).toBeVisible()
    expect(cancel).toHaveBeenCalledWith(next.requestId)
    await act(async () => second.resolve(saved))
    expect(toggle).not.toBeChecked()
    expectThumbnail(trigger(), draftThumbnail)
    expect(screen.queryByText(saved.source)).not.toBeInTheDocument()
    await user.click(button('Save'))
    expect(onSubmit).toHaveBeenCalledWith({ icon: 'project:new.png' })
  })

  it('resumes only unfinished automatic previews on visibility changes and cancels on close', async () => {
    const { user, openFiles, update, onSubmit } = renderEditor({ initialIcon: 'lucide:folder' })
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    const setHidden = (value: boolean) => {
      hidden.mockReturnValue(value)
      fireEvent(document, new Event('visibilitychange'))
    }
    const first = Promise.withResolvers<unknown>()
    const pending = Promise.withResolvers<unknown>()
    detect.mockReturnValueOnce(first.promise).mockResolvedValueOnce(detected).mockReturnValueOnce(pending.promise)
    await openFiles()
    await user.click(automatic())
    await user.click(screen.getByLabelText('Project name'))
    expect(cancel).not.toHaveBeenCalled()
    setHidden(true)
    expect(cancel).toHaveBeenCalledWith(detect.mock.calls[0][0].requestId)
    setHidden(false)
    await waitFor(() => expectThumbnail(trigger(), draftThumbnail))
    await act(async () => first.resolve({ status: 'missing' }))
    setHidden(true)
    setHidden(false)
    await openFiles()
    expect(await screen.findByText(detected.source)).toBeVisible()
    expect(detect).toHaveBeenCalledTimes(2)
    await user.click(refresh())
    await user.click(button('Cancel'))
    update({ open: false })
    expect(cancel).toHaveBeenCalledWith(detect.mock.calls[2][0].requestId)
    await act(async () => pending.resolve({ status: 'missing' }))
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('waits for the source before pinning the detected image and applies it only on save', async () => {
    query.mockResolvedValueOnce([{ ...saved, source: undefined }])
    const { user, openFiles, onSubmit } = renderEditor()
    const panel = await openFiles()
    await waitFor(() => expectThumbnail(panel, savedThumbnail))
    expect(automatic()).toBeDisabled()
    window.dispatchEvent(new Event('focus'))
    expect(await screen.findByText(saved.source)).toBeVisible()
    await user.click(automatic())
    expect(automatic()).not.toBeChecked()
    expect(within(panel).queryByRole('textbox')).not.toBeInTheDocument()
    expectThumbnail(panel, savedThumbnail)
    expect(onSubmit).not.toHaveBeenCalled()
    await user.click(button('Save'))
    expect(onSubmit).toHaveBeenCalledWith({ icon: 'project:build/icon.png' })
  })

  it.each(['build/icon.svg', 'favicon.ico', 'App.icns', 'Studio.icon/icon.json'])(
    'pins the detected source %s when automatic discovery is turned off and shows it on reopen',
    async (source) => {
      query.mockResolvedValue([{ ...saved, source }])
      const { user, openFiles, onSubmit } = renderEditor()
      const panel = await openFiles()
      expect(await screen.findByText(source)).toBeVisible()
      await user.click(automatic())
      expect(automatic()).not.toBeChecked()
      expectThumbnail(panel, savedThumbnail)
      expect(onSubmit).not.toHaveBeenCalled()
      await user.click(button('Save'))
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ icon: `project:${source}` })

      cleanup()
      query.mockResolvedValue([{ ...saved, source, pinned: true }])
      const reopened = renderEditor({ initialIcon: 'project' })
      const reopenedPanel = await reopened.openFiles()
      expect(await screen.findByText(source)).toBeVisible()
      expect(automatic()).not.toBeChecked()
      expectThumbnail(reopenedPanel, savedThumbnail)
    }
  )

  it('drops a manual image when switching back to automatic without a registered workspace', async () => {
    const { user, openFiles, onSubmit } = renderEditor({
      initialIcon: 'project:assets/logo.png',
      workspaceId: undefined
    })
    await openFiles()
    expect(screen.getByText('assets/logo.png')).toBeVisible()
    expect(button('Change image…')).toBeDisabled()
    await user.click(automatic())
    expect(screen.queryByText('assets/logo.png')).not.toBeInTheDocument()
    expect(within(trigger()).queryByAltText('')).not.toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
    await user.click(button('Save'))
    expect(onSubmit).toHaveBeenCalledWith({ icon: null })
    expect(ipcRequestMock).not.toHaveBeenCalled()
  })

  it('preserves the detected image on invalid input and lets the same file succeed after a retry', async () => {
    const { user, openFiles, onSubmit } = renderEditor(
      { workspacePath: 'D:/repo' },
      userEvent.setup({ applyAccept: false })
    )
    vi.mocked(window.api.file.getPathForFile).mockImplementation((file) =>
      file.name === 'outside.png' ? 'D:/repo-other/outside.png' : `d:\\repo\\assets\\${file.name}`
    )
    const panel = await openFiles()
    await waitFor(() => expectThumbnail(panel, savedThumbnail))
    const input = imageInput()
    const open = vi.fn()
    input.addEventListener('click', open)
    await user.click(button('Choose image…'))
    expect(open).toHaveBeenCalledOnce()

    for (const name of ['outside.png', 'icon.svg']) {
      await user.upload(input, new File(['invalid'], name))
      expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('agent.workspace.icon.invalid_path'))
    }
    await user.upload(input, new File([new Uint8Array(WORKSPACE_ICON_MAX_IMAGE_BYTES + 1)], 'large.png'))
    expect(screen.getByRole('alert')).toHaveTextContent(
      i18n.t('message.error.avatar_image_too_large', { limit: '4 MiB' })
    )
    expect(canPin).not.toHaveBeenCalled()

    const file = new File([new Uint8Array(WORKSPACE_ICON_MAX_IMAGE_BYTES)], 'my icon.webp', { type: 'image/webp' })
    canPin.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('Unavailable'))
    createPreview.mockRejectedValueOnce(new Error('Image decoding failed'))
    for (let attempt = 0; attempt < 3; attempt++) {
      await user.upload(input, file)
      expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('agent.workspace.icon.choose_failed'))
      expect(button('Save')).toBeDisabled()
    }
    expect(canPin).toHaveBeenCalledWith({ workspaceId: 'project', icon: 'project:assets/my icon.webp' })
    expect(createPreview).toHaveBeenCalledOnce()
    expect(automatic()).toBeChecked()
    expectThumbnail(panel, savedThumbnail)
    await user.upload(input, file)
    expect(await screen.findByText('assets/my icon.webp')).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(automatic()).not.toBeChecked()
    expectThumbnail(panel, draftThumbnail)
    expectThumbnail(trigger(), draftThumbnail)
    expect(onSubmit).not.toHaveBeenCalled()
    await user.click(button('Save'))
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ icon: 'project:assets/my icon.webp' })
  })

  it('saves a different pinned image and refreshes views that still have the same marker', async () => {
    query.mockResolvedValue([{ ...saved, pinned: true }])
    const { user, openFiles, onSubmit } = renderEditor({ initialIcon: 'project' })
    await openFiles()
    expect(await screen.findByText(saved.source)).toBeVisible()
    expect(automatic()).not.toBeChecked()
    await user.upload(imageInput(), png('other.png'))
    await waitFor(() => expectThumbnail(trigger(), draftThumbnail))
    expect(onSubmit).not.toHaveBeenCalled()
    await user.click(button('Save'))
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ icon: 'project:other.png' })
    expect(ipcRequestMock).toHaveBeenCalledWith('ai.agent.workspace.icon.invalidate', { workspaceId: 'project' })
  })

  it.each(['project', null])(
    'publishes a new preview of %s only on save without rewriting the same choice',
    async (initialIcon) => {
      query.mockResolvedValue([{ ...saved, pinned: initialIcon ? true : undefined }])
      detect.mockResolvedValue({ ...detected, source: saved.source })
      const { user, openFiles, onSubmit, onOpenChange } = renderEditor({ initialIcon })
      const panel = await openFiles()
      await waitFor(() => expectThumbnail(panel, savedThumbnail))
      if (initialIcon) {
        vi.mocked(window.api.file.getPathForFile).mockReturnValue('/project/build/icon.png')
        await user.upload(imageInput(), png('icon.png'))
      } else {
        await user.click(automatic())
        await user.click(automatic())
      }
      await waitFor(() => expectThumbnail(trigger(), draftThumbnail))
      await user.keyboard('{Escape}')
      expect(ipcRequestMock).not.toHaveBeenCalledWith('ai.agent.workspace.icon.invalidate', expect.anything())
      await user.click(button('Save'))
      expect(ipcRequestMock).toHaveBeenCalledWith('ai.agent.workspace.icon.invalidate', { workspaceId: 'project' })
      expect(onSubmit).not.toHaveBeenCalled()
      expect(onOpenChange).toHaveBeenCalledWith(false)
    }
  )

  it('waits for an image before saving a rename, even if the picker has closed', async () => {
    const pending = Promise.withResolvers<string>()
    createPreview.mockReturnValueOnce(pending.promise)
    const pin = Promise.withResolvers<boolean>()
    const { user, openFiles, onSubmit } = renderEditor()
    const name = screen.getByLabelText('Project name')
    const save = button('Save')
    await user.type(name, ' 2')
    expect(save).toBeEnabled()
    const rejected = Promise.withResolvers<boolean>()
    canPin.mockReturnValueOnce(rejected.promise).mockReturnValueOnce(pin.promise)
    const panel = await openFiles()
    await user.upload(imageInput(), png('slow.png'))
    expect(save).toBeDisabled()
    expect(button('Cancel')).toBeEnabled()
    await user.click(name)
    await waitFor(() => expect(panel).not.toBeInTheDocument())
    await user.keyboard('{Enter}')
    expect(onSubmit).not.toHaveBeenCalled()
    expect(createPreview).not.toHaveBeenCalled()
    await act(async () => rejected.resolve(false))
    expect(toast.error).toHaveBeenCalledWith(i18n.t('agent.workspace.icon.choose_failed'))
    await openFiles()
    await user.upload(imageInput(), png('slow.png'))
    await user.click(name)
    await act(async () => pin.resolve(true))
    expect(save).toBeDisabled()
    await act(async () => pending.resolve(draftThumbnail))
    expectThumbnail(trigger(), draftThumbnail)
    await user.click(save)
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ name: 'App 2', icon: 'project:slow.png' })
  })

  it('ignores a late image preview after leaving the editor and opening another project', async () => {
    const pending = Promise.withResolvers<string>()
    createPreview.mockReturnValueOnce(pending.promise)
    const { user, openFiles, update, onSubmit } = renderEditor()
    await openFiles()
    const file = png('slow.png')
    await user.upload(imageInput(), file)
    expect(createPreview).toHaveBeenCalledWith(file)
    update({ open: false })
    query.mockResolvedValue([{ ...saved, workspaceId: 'other', source: 'current.png', pinned: true }])
    update({ workspaceId: 'other', workspacePath: '/other', initialIcon: 'project' })
    const panel = await openFiles()
    expect(await screen.findByText('current.png')).toBeVisible()
    await act(async () => pending.resolve(draftThumbnail))
    expect(screen.getByText('current.png')).toBeVisible()
    expectThumbnail(panel, savedThumbnail)
    expect(button('Save')).toBeDisabled()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('offers keyboard help and refreshes the saved icon without submitting or keeping ambiguous artwork', async () => {
    const { user, openFiles, onSubmit } = renderEditor()
    const panel = await openFiles()
    expect(await screen.findByText(saved.source)).toBeVisible()
    const help = screen.getByRole('img', { name: 'Help' })
    automatic().focus()
    await user.tab({ shift: true })
    expect(help).toHaveFocus()
    expect(await screen.findByRole('tooltip', { name: i18n.t('agent.workspace.icon.automatic_hint') })).toBeVisible()
    const action = refresh()
    await user.click(action)
    await waitFor(() => expect(action).toHaveAttribute('aria-busy', 'true'))
    expect(action).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(refreshSaved).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'project' })
    query.mockResolvedValueOnce([{ workspaceId: 'project', status: 'ambiguous', revision: 3 }])
    window.dispatchEvent(new Event('focus'))
    expect(await screen.findByText(i18n.t('agent.workspace.icon.ambiguous'))).toBeVisible()
    expect(screen.queryByText(saved.source)).not.toBeInTheDocument()
    expect(within(panel).queryByAltText('')).not.toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
    expect(button('Save')).toBeDisabled()
  })

  // A 505-character match is valid for discovery but exceeds the saved limit with the project: prefix.
  const longSource = `${'a'.repeat(248)}/${'b'.repeat(248)}/app.png`
  it.each([
    { reason: 'detection finds no image', source: undefined },
    { reason: 'the detected path cannot be saved', source: longSource }
  ])('saves a fixed folder when $reason and blocks edits while saving', async ({ source }) => {
    const match = source ? { ...saved, source } : { workspaceId: 'project', revision: 1, status: 'missing' }
    query.mockResolvedValue([match])
    const { user, openFiles, onSubmit, onOpenChange } = renderEditor()
    const pending = Promise.withResolvers<boolean>()
    onSubmit.mockReturnValue(pending.promise)
    await openFiles()
    expect(await screen.findByText(source ?? i18n.t('agent.workspace.icon.missing'))).toBeVisible()
    await user.click(automatic())
    if (source) expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('agent.workspace.icon.path_too_long'))
    await user.click(button('Save'))
    expect(onSubmit).toHaveBeenCalledWith({ icon: 'lucide:folder' })
    expect(trigger()).toBeDisabled()
    pending.resolve(true)
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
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
    expect(toast.success).toHaveBeenCalledWith('Copied')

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
