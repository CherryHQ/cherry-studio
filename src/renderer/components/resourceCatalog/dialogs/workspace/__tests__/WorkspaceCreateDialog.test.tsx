import { versionControlPlugin, versionControlPublication } from '@test-helpers/renderer/versionControl'
import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'
import { agentWorkspaceSourceSlot, type AgentWorkspaceSourceDraft } from '@cherrystudio/plugin-sdk/ui/agent'
import { KeepAliveActivity } from '@renderer/components/layout/KeepAliveActivity'
import { CherryPluginUiHostProvider } from '@renderer/components/plugins/CherryPluginUiHostProvider'
import { createWorkspaceIconPreview } from '@renderer/components/resourceCatalog/workspaceIconPreview'
import { ipcApi } from '@renderer/ipc'
import { UiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { workspaceCreationTaskService } from '@renderer/services/WorkspaceCreationTaskService'

import { WorkspaceCreateDialog } from '../WorkspaceCreateDialog'

vi.unmock('@cherrystudio/ui')

const preview = 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=='
vi.mock('@renderer/components/resourceCatalog/workspaceIconPreview', () => ({
  createWorkspaceIconPreview: vi.fn(async (_file: File) => preview)
}))

const savedWorkspace = {
  id: 'existing',
  name: 'demo',
  path: '/tmp/projects/demo',
  type: 'user',
  orderKey: 'a',
  icon: 'url:https://example.com/avatar.png',
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:00:00.000Z'
} as const

afterEach(() => {
  cleanup()
  MockUseDataApiUtils.resetMocks()
  vi.restoreAllMocks()
})

const button = (name: string) => screen.getByRole('button', { name })
const iconTrigger = () => button('Select project icon')
const localIcon = 'project:assets/logo.png'
const firstFolder = { path: savedWorkspace.path, selectionId: 'a803aa62-1f46-4cf2-9390-266f31336cd3' }
const nextFolder = { path: '/tmp/projects/other', selectionId: 'fde118a2-4581-4093-b78b-a971a6c38c2b' }
const autoMatch = { status: 'found', source: 'build/icon.png', thumbnail: preview } as const

async function openCreation(icon: string | null = savedWorkspace.icon, registry = new UiPluginRegistry()) {
  await i18n.changeLanguage('en-US')
  const user = userEvent.setup()
  const folders = [firstFolder, nextFolder]
  const detect = vi.fn().mockResolvedValue({ status: 'missing' })
  const canPin = vi.fn().mockResolvedValue(true)
  const created = vi.fn()
  const request = vi.spyOn(ipcApi, 'request').mockImplementation(async (route, input) => {
    if (route === 'ai.agent.workspace.select_folder') return folders.shift() ?? null
    if (route === 'ai.agent.workspace.icon.preview') return detect(input)
    if (route === 'ai.agent.workspace.icon.can_pin') return canPin(input)
    if (route === 'ai.agent.workspace.icon.matches_pin') return true
    if (route === 'file.select_folder') return '/tmp/projects'
    if (route === 'ai.agent.workspace.get_create_defaults') return { defaultProjectsDir: '/tmp', gitAvailable: false }
    if (route === 'ai.agent.workspace.register' || route === 'ai.agent.workspace.create_empty')
      return { ...savedWorkspace, icon }
    if (
      route === 'ai.agent.workspace.icon.cancel_preview' ||
      route === 'ai.agent.workspace.icon.forget' ||
      route === 'ai.agent.workspace.icon.invalidate'
    )
      return
    throw new Error('Unexpected IPC route: ' + route)
  })
  const patch = vi.fn().mockResolvedValue({ ...savedWorkspace, icon: 'project' })
  MockUseDataApiUtils.mockMutationWithTrigger('PATCH', '/agent-workspaces/:workspaceId', patch)
  const form = <WorkspaceCreateDialog open onOpenChange={vi.fn()} onCreated={created} registry={registry} />
  const view = (mode: 'visible' | 'hidden') => <KeepAliveActivity mode={mode}>{form}</KeepAliveActivity>
  const { unmount, rerender } = render(view('visible'))
  const show = (mode: 'visible' | 'hidden') => rerender(view(mode))
  const selectFolder = () => user.click(button('Select Folder'))
  return { user, selectFolder, show, unmount, request, detect, canPin, patch, created }
}

it.each([savedWorkspace.icon, 'project', null])(
  'previews a local folder before opening the picker and preserves the registered choice %s',
  async (icon) => {
    const { user, selectFolder, request, detect, patch, created } = await openCreation(icon)
    detect.mockResolvedValue(autoMatch)
    await selectFolder()
    expect(await within(iconTrigger()).findByAltText('')).toHaveAttribute('src', preview)
    expect(detect).toHaveBeenCalledWith({ selectionId: firstFolder.selectionId, requestId: expect.any(String) })
    expect(request).not.toHaveBeenCalledWith('ai.agent.workspace.register', expect.anything())

    await user.click(iconTrigger())
    expect(await screen.findByText(autoMatch.source)).toBeVisible()
    await user.click(button('Create'))
    expect(request).toHaveBeenCalledWith(
      'ai.agent.workspace.register',
      expect.objectContaining({ path: firstFolder.path, icon: null })
    )
    expect(created).toHaveBeenCalledWith({ ...savedWorkspace, icon })
    expect(patch).not.toHaveBeenCalled()
    if (icon === null)
      expect(request).toHaveBeenCalledWith('ai.agent.workspace.icon.invalidate', { workspaceId: savedWorkspace.id })
    else expect(request).not.toHaveBeenCalledWith('ai.agent.workspace.icon.invalidate', expect.anything())
  }
)

it('keeps the latest folder across late and cancelled selections and releases it on close', async () => {
  const { user, selectFolder, request, detect, unmount, show } = await openCreation()
  const late = Promise.withResolvers<typeof autoMatch>()
  detect.mockReturnValueOnce(late.promise).mockResolvedValue({ ...autoMatch, source: 'next.png' })
  await selectFolder()
  expect(button('Create')).toBeEnabled()
  await selectFolder()
  expect(request).toHaveBeenCalledWith('ai.agent.workspace.icon.cancel_preview', {
    requestId: detect.mock.calls[0][0].requestId
  })
  await selectFolder()
  await act(async () => late.resolve(autoMatch))
  await user.click(iconTrigger())
  expect(await screen.findByText('next.png')).toBeVisible()
  expect(screen.queryByText(autoMatch.source)).not.toBeInTheDocument()
  expect(detect).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenCalledWith('ai.agent.workspace.icon.forget', { selectionId: firstFolder.selectionId })
  show('hidden')
  show('visible')
  expect(request).not.toHaveBeenCalledWith('ai.agent.workspace.icon.forget', { selectionId: nextFolder.selectionId })
  show('hidden')
  unmount()
  expect(request).toHaveBeenCalledWith('ai.agent.workspace.icon.forget', { selectionId: nextFolder.selectionId })
  expect(request).not.toHaveBeenCalledWith('ai.agent.workspace.register', expect.anything())
})

it('skips detection for a fixed icon and previews immediately when re-enabled', async () => {
  const { user, selectFolder, detect } = await openCreation()
  detect.mockResolvedValueOnce(autoMatch)
  await user.click(iconTrigger())
  await user.click(screen.getByRole('switch'))
  await selectFolder()
  expect(detect).not.toHaveBeenCalled()
  await user.click(iconTrigger())
  await user.click(await screen.findByRole('tab', { name: 'Project files' }))
  await user.click(screen.getByRole('switch'))
  expect(await screen.findByText(autoMatch.source)).toBeVisible()
  expect(within(iconTrigger()).getByAltText('')).toHaveAttribute('src', preview)
  await user.click(button('Automatically detect the icon again'))
  expect(detect).toHaveBeenCalledTimes(2)
  expect(within(iconTrigger()).queryByAltText('')).not.toBeInTheDocument()
})

async function chooseLocalImage(registeredIcon: string = savedWorkspace.icon) {
  const form = await openCreation(registeredIcon)
  const { user, selectFolder } = form
  const api = window.api
  const file = new File(['image'], 'logo.png', { type: 'image/png' })
  const getPathForFile = () => `${savedWorkspace.path}/assets/logo.png`
  vi.stubGlobal('api', { ...api, file: { ...api.file, getPathForFile } })
  onTestFinished(() => {
    vi.stubGlobal('api', api)
  })
  await selectFolder()
  await user.click(iconTrigger())
  const panel = await screen.findByRole('tabpanel', { name: 'Project files' })
  await user.click(within(panel).getByRole('button', { name: 'Choose image…' }))
  // The native file input is hidden behind the chooser.
  const input = panel.querySelector<HTMLInputElement>('input[type="file"]')!
  await user.upload(input, file)
  return { ...form, input, file }
}

it('waits for the preview and keeps the relative path when a replacement is cancelled', async () => {
  const pending = Promise.withResolvers<string>()
  vi.mocked(createWorkspaceIconPreview).mockReturnValueOnce(pending.promise)
  const { user, input, request, patch, canPin } = await chooseLocalImage()
  expect(canPin).toHaveBeenCalledWith({ selectionId: firstFolder.selectionId, icon: localIcon })
  expect(button('Create')).toBeDisabled()
  expect(button('Cancel')).toBeEnabled()
  await act(async () => pending.resolve(preview))
  const path = await screen.findByRole('group', { name: 'Icon path' })
  expect(path).toHaveTextContent('assets/logo.png')
  expect(within(path).getByAltText('')).toHaveAttribute('src', preview)
  expect(within(iconTrigger()).getByAltText('')).toHaveAttribute('src', preview)
  await user.click(button('Change image…'))
  fireEvent(input, new Event('cancel', { bubbles: true }))
  expect(within(iconTrigger()).getByAltText('')).toHaveAttribute('src', preview)
  await user.click(button('Create'))
  expect(request).toHaveBeenCalledWith(
    'ai.agent.workspace.register',
    expect.objectContaining({ path: savedWorkspace.path, icon: localIcon })
  )
  expect(patch).toHaveBeenCalledWith({ params: { workspaceId: savedWorkspace.id }, body: { icon: localIcon } })
})

it('invalidates a replacement at the same path only after registration', async () => {
  const { user, request, patch } = await chooseLocalImage('project')
  expect(request).not.toHaveBeenCalledWith('ai.agent.workspace.icon.invalidate', expect.anything())
  await user.click(button('Create'))
  expect(request).toHaveBeenCalledWith('ai.agent.workspace.icon.matches_pin', {
    workspaceId: savedWorkspace.id,
    icon: localIcon
  })
  expect(request).toHaveBeenCalledWith('ai.agent.workspace.icon.invalidate', { workspaceId: savedWorkspace.id })
  expect(patch).not.toHaveBeenCalled()
})

it('discards a pending replacement and the previous image after switching folders', async () => {
  const { user, input, file, selectFolder, request, patch, canPin } = await chooseLocalImage()
  const late = Promise.withResolvers<boolean>()
  canPin.mockReturnValueOnce(late.promise)
  await user.upload(input, file)
  expect(button('Create')).toBeDisabled()
  await user.click(iconTrigger())
  await selectFolder()
  expect(button('Create')).toBeEnabled()
  await act(async () => late.resolve(true))
  expect(within(iconTrigger()).queryByAltText('')).not.toBeInTheDocument()
  await user.click(button('Create'))
  expect(request).toHaveBeenCalledWith(
    'ai.agent.workspace.register',
    expect.objectContaining({ path: nextFolder.path, icon: null })
  )
  expect(patch).not.toHaveBeenCalled()
})

it('drops the local image and creates an empty project on Enter without scanning its parent', async () => {
  const { user, selectFolder, request, detect } = await chooseLocalImage()
  expect(within(iconTrigger()).getByAltText('')).toHaveAttribute('src', preview)
  await user.click(iconTrigger())
  await waitFor(() => expect(screen.queryByRole('tabpanel', { name: 'Project files' })).not.toBeInTheDocument())
  request.mockClear()
  detect.mockClear()
  await user.click(screen.getByRole('tab', { name: 'Empty project' }))
  expect(within(iconTrigger()).queryByAltText('')).not.toBeInTheDocument()
  await user.click(iconTrigger())
  expect(await screen.findByRole('button', { name: 'Choose image…' })).toBeDisabled()
  await user.click(iconTrigger())
  await selectFolder()
  expect(request).toHaveBeenCalledWith('file.select_folder', expect.objectContaining({ defaultPath: '/tmp' }))
  await user.type(screen.getByRole('textbox', { name: 'Project name' }), 'fresh{Enter}')
  expect(request).toHaveBeenCalledWith('ai.agent.workspace.create_empty', {
    parentDir: '/tmp/projects',
    name: 'fresh',
    initGit: false
  })
  expect(detect).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalledWith('ai.agent.workspace.icon.query', expect.anything())
})

it.each([
  { choice: 'Untouched', role: undefined, expected: 'lucide:rocket' },
  { choice: 'Automatically detect the project icon', role: 'switch', expected: null },
  { choice: 'Folder', role: 'radio', expected: 'lucide:folder' }
])('reconciles a late plugin suggestion with the selected icon ($choice)', async ({ choice, role, expected }) => {
  const registry = new UiPluginRegistry()
  registry.registerPlugin(
    defineUiPlugin({
      id: 'fixture.icons',
      setup(api) {
        api.contribute(agentWorkspaceSourceSlot, {
          id: 'repo',
          labelKey: 'common.download',
          component: ({ onDraftChange }) => {
            const draft: AgentWorkspaceSourceDraft = {
              canSubmit: true,
              suggestedIcon: 'lucide:code',
              prepare: async () => {
                await Promise.resolve()
                onDraftChange({ ...draft, suggestedIcon: 'lucide:rocket' })
                return { path: savedWorkspace.path, suggestedIcon: role ? 'lucide:globe' : 'lucide:unknown' }
              }
            }
            return (
              <button type="button" onClick={() => onDraftChange(draft)}>
                Select repo
              </button>
            )
          }
        })
      }
    })
  )
  const { user, request, patch } = await openCreation(savedWorkspace.icon, registry)
  patch.mockResolvedValue({ ...savedWorkspace, icon: expected })
  await user.click(screen.getByRole('tab', { name: 'Download' }))
  await user.click(button('Select repo'))
  if (role) {
    await user.click(iconTrigger())
    await user.click(await screen.findByRole('tab', { name: role === 'radio' ? 'Icons' : 'Project files' }))
    await user.click(await screen.findByRole(role, { name: choice }))
  }
  await user.click(button('Create'))
  expect(request).toHaveBeenCalledWith('ai.agent.workspace.register', expect.objectContaining({ icon: expected }))
  if (role) expect(patch).toHaveBeenCalledWith({ params: { workspaceId: savedWorkspace.id }, body: { icon: expected } })
  else expect(patch).not.toHaveBeenCalled()
})

it('preserves the Git URL and branch when switching project sources', async () => {
  await i18n.changeLanguage('en-US')
  const user = userEvent.setup()
  const registry = new UiPluginRegistry()
  vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
    if (route === 'plugin.list') return [versionControlPlugin]
    if (route === 'plugin.ui_manifest') return versionControlPublication
    if (route === 'plugin.rpc.call') return { ok: true, data: { reposRoot: '/tmp/repos' } }
    if (route === 'ai.agent.workspace.get_create_defaults') {
      return { defaultProjectsDir: '/tmp/projects', gitAvailable: true }
    }
    throw new Error(`Unexpected IPC route: ${route}`)
  })

  const view = render(<CherryPluginUiHostProvider registry={registry}>{null}</CherryPluginUiHostProvider>)
  await act(() => vi.dynamicImportSettled())
  await waitFor(() => expect(i18n.hasResourceBundle('en-US', 'plugin:test.version-control')).toBe(true))
  const dialog = (open: boolean) => (
    <CherryPluginUiHostProvider registry={registry}>
      <WorkspaceCreateDialog open={open} onOpenChange={vi.fn()} onCreated={vi.fn()} registry={registry} />
    </CherryPluginUiHostProvider>
  )

  view.rerender(dialog(true))
  const url = 'https://git.example.com/qa/project.git'
  const branch = 'qa/feature'
  const urlField = { name: 'Repository URL' }
  const branchField = { name: 'Branch (optional)' }
  const gitTab = await screen.findByRole('tab', { name: 'Git' })
  expect(screen.queryByLabelText(urlField.name)).not.toBeInTheDocument()
  await user.click(gitTab)
  await waitFor(() =>
    expect(ipcApi.request).toHaveBeenCalledWith(
      'plugin.rpc.call',
      expect.objectContaining({ pluginId: versionControlPlugin.id })
    )
  )
  await user.type(screen.getByRole('textbox', urlField), url)
  await user.type(screen.getByRole('textbox', branchField), branch)

  await user.click(screen.getByRole('tab', { name: 'Empty project' }))
  expect(screen.queryByRole('textbox', urlField)).not.toBeInTheDocument()
  expect(screen.queryByRole('textbox', branchField)).not.toBeInTheDocument()
  const create = screen.getByRole('button', { name: 'Create' })
  expect(create).toBeDisabled()

  await user.click(gitTab)
  expect([
    screen.getByRole<HTMLInputElement>('textbox', urlField).value,
    screen.getByRole<HTMLInputElement>('textbox', branchField).value
  ]).toEqual([url, branch])
  expect(create).toBeEnabled()

  view.rerender(dialog(false))
  view.rerender(dialog(true))
  await user.click(await screen.findByRole('tab', { name: 'Git' }))
  expect(screen.getByRole('textbox', urlField)).toHaveValue('')
  expect(screen.getByRole('textbox', branchField)).toHaveValue('')
})

it.each(['qa-release', 'qa-annotated', 'missing'])(
  'shows a Chinese rejection for %s on every attempt and accepts a branch',
  async (branch) => {
    await i18n.changeLanguage('zh-CN')
    const user = userEvent.setup()
    const registry = new UiPluginRegistry()
    const onOpenChange = vi.fn()
    const startTask = vi
      .spyOn(workspaceCreationTaskService, 'startTask')
      .mockReturnValue({ taskId: 'clone', deduplicated: false })
    const missing = branch === 'missing'
    const error = new PluginError(
      PluginErrorCode.INVALID_ARGUMENT,
      missing
        ? 'Remote branch "missing" was not found.'
        : `"${branch}" is a Git tag, not a branch. Enter a remote branch name.`,
      { outcome: 'not-dispatched', data: { reason: missing ? 'branch_not_found' : 'tag_not_branch', branch } }
    )
    const preflight = vi.fn((input: { branch: string }) =>
      input.branch === 'feat/demo'
        ? { ok: true, data: { status: 'clone', targetPath: '/tmp/repos/demo', defaultName: 'demo' } }
        : { ok: false, error: error.toJSON() }
    )
    const request = vi.spyOn(ipcApi, 'request').mockImplementation(async (route, payload) => {
      if (route === 'plugin.list') return [versionControlPlugin]
      if (route === 'plugin.ui_manifest') return versionControlPublication
      if (route === 'plugin.rpc.call') {
        const { path, input } = payload as { path: string[]; input: { branch: string } }
        if (path.join('.') === 'repo.preflightClone') return preflight(input)
        if (path.join('.') === 'repo.getReposRoot') return { ok: true, data: { reposRoot: '/tmp/repos' } }
      }
      if (route === 'ai.agent.workspace.get_create_defaults')
        return { defaultProjectsDir: '/tmp/projects', gitAvailable: true }
      throw new Error(`Unexpected IPC route: ${route}`)
    })
    const view = render(<CherryPluginUiHostProvider registry={registry}>{null}</CherryPluginUiHostProvider>)
    await act(() => vi.dynamicImportSettled())
    await waitFor(() => expect(i18n.hasResourceBundle('zh-CN', 'plugin:test.version-control')).toBe(true))
    view.rerender(
      <CherryPluginUiHostProvider registry={registry}>
        <WorkspaceCreateDialog open onOpenChange={onOpenChange} onCreated={vi.fn()} registry={registry} />
      </CherryPluginUiHostProvider>
    )
    await user.click(await screen.findByRole('tab', { name: 'Git' }))
    await user.type(screen.getByLabelText('仓库地址'), 'https://git.example.com/team/demo.git')
    const field = screen.getByLabelText('分支（可选）')
    await user.type(field, branch)
    const submit = screen.getByRole('button', { name: '创建' })
    for (const attempt of [1, 2]) {
      await user.click(submit)
      const alert = await screen.findByRole('alert')
      expect(alert.textContent).toBe(
        missing ? '未找到远程分支“missing”。' : `“${branch}”是 Git 标签，不是分支。请填写远程分支名。`
      )
      expect(preflight).toHaveBeenCalledTimes(attempt)
      expect(onOpenChange).not.toHaveBeenCalled()
      expect(screen.getByRole('dialog')).toBeVisible()
      expect(request.mock.calls.some(([route]) => route === 'ai.agent.workspace.register')).toBe(false)
      expect(startTask).not.toHaveBeenCalled()
    }
    await user.clear(field)
    await user.type(field, 'feat/demo')
    await user.click(submit)
    await waitFor(() => expect(startTask).toHaveBeenCalledOnce())
    expect(onOpenChange).toHaveBeenCalledWith(false)
  }
)

it('restores the failed GitHub task repository after switching sources while repositories load', async () => {
  await i18n.changeLanguage('en-US')
  const user = userEvent.setup()
  const registry = new UiPluginRegistry()
  const nameWithOwner = 'octocat/project'
  const repoList = {
    items: [{ token: 'selected', label: nameWithOwner, name: 'project', path: '/tmp/repos/' + nameWithOwner }]
  }
  const pendingRepoList = Promise.withResolvers<typeof repoList>()
  const listRepos = vi.fn(() => pendingRepoList.promise)
  vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
    if (route === 'plugin.list')
      return [{ id: 'cherry.github', installState: 'installed-enabled', runtimeState: 'active', generation: 1 }]
    if (route === 'plugin.ui_manifest')
      return {
        kind: 'surfaces',
        pluginId: 'cherry.github',
        generation: 1,
        declaration: {
          workspace: { id: 'github-repo', labelKey: 'GitHub', search: 'Find', empty: 'None', more: 'More' }
        }
      }
    if (route === 'plugin.workspace.list') return listRepos()
    if (route === 'ai.agent.workspace.get_create_defaults') {
      return { defaultProjectsDir: '/tmp/projects', gitAvailable: true }
    }
    throw new Error(`Unexpected IPC route: ${route}`)
  })

  const view = render(<CherryPluginUiHostProvider registry={registry}>{null}</CherryPluginUiHostProvider>)
  await act(() => vi.dynamicImportSettled())
  await waitFor(() => expect(i18n.hasResourceBundle('en-US', 'plugin:cherry.github')).toBe(true))
  const source = registry.getExtensions(agentWorkspaceSourceSlot)[0]
  view.rerender(
    <CherryPluginUiHostProvider registry={registry}>
      <WorkspaceCreateDialog
        open
        onOpenChange={vi.fn()}
        onCreated={vi.fn()}
        registry={registry}
        initialDraft={{
          sourceKey: source.pluginId + ':' + source.contribution.id,
          sourceFormState: 'selected',
          name: 'project',
          isNameManuallyEdited: false,
          icon: null,
          isIconManuallyEdited: false,
          replaceTaskId: 'failed-github-task'
        }}
      />
    </CherryPluginUiHostProvider>
  )

  const githubTab = { name: 'GitHub' }
  const create = screen.getByRole('button', { name: 'Create' })
  expect(within(await screen.findByRole('tabpanel', githubTab)).getByText('Loading...')).toBeVisible()
  expect(create).toBeDisabled()

  await user.click(screen.getByRole('tab', { name: 'Empty project' }))
  expect(screen.queryByRole('tabpanel', githubTab)).not.toBeInTheDocument()
  pendingRepoList.resolve(repoList)
  await waitFor(() => expect(screen.getByText(nameWithOwner)).not.toBeVisible())
  expect(create).toBeDisabled()
  await user.click(screen.getByRole('tab', githubTab))
  expect(await screen.findByRole('button', { name: nameWithOwner })).toHaveAttribute('aria-pressed', 'true')
  await waitFor(() => expect(create).toBeEnabled())
  const panel = () => within(screen.getByRole('tabpanel', githubTab))
  await user.type(panel().getByRole('textbox'), 'octo')
  await user.click(screen.getByRole('tab', { name: 'Empty project' }))
  expect(create).toBeDisabled()
  await user.click(screen.getByRole('tab', githubTab))
  expect(panel().getByRole('textbox')).toHaveValue('octo')
  expect(panel().getByRole('button', { name: nameWithOwner })).toHaveAttribute('aria-pressed', 'true')
  expect(listRepos).toHaveBeenCalledTimes(1)
})
