import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { afterEach, expect, it, vi } from 'vitest'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { CherryPluginUiHostProvider } from '@renderer/components/plugins/CherryPluginUiHostProvider'
import { ipcApi } from '@renderer/ipc'
import { UiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { workspaceCreationTaskService } from '@renderer/services/WorkspaceCreationTaskService'

import { WorkspaceCreateDialog } from '../WorkspaceCreateDialog'

vi.unmock('@cherrystudio/ui')

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('preserves the Git URL and branch when switching project sources', async () => {
  await i18n.changeLanguage('en-US')
  const user = userEvent.setup()
  const registry = new UiPluginRegistry()
  vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
    if (route === 'plugin.list') return [{ id: 'builtin.vcs', installState: 'installed-enabled' }]
    if (route === 'plugin.rpc.call') return { ok: true, data: { reposRoot: '/tmp/repos' } }
    if (route === 'ai.agent.workspace.get_create_defaults') {
      return { defaultProjectsDir: '/tmp/projects', gitAvailable: true }
    }
    throw new Error(`Unexpected IPC route: ${route}`)
  })

  const view = render(<CherryPluginUiHostProvider registry={registry}>{null}</CherryPluginUiHostProvider>)
  await waitFor(() => expect(i18n.hasResourceBundle('en-US', 'plugin:builtin.vcs')).toBe(true))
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
      if (route === 'plugin.list') return [{ id: 'builtin.vcs', installState: 'installed-enabled' }]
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
    await waitFor(() => expect(i18n.hasResourceBundle('zh-CN', 'plugin:builtin.vcs')).toBe(true))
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
  const reposRoot = '/tmp/repos'
  const repoList = {
    viewerLogin: 'octocat',
    host: 'github.com',
    reposRoot,
    items: [
      {
        owner: 'octocat',
        repo: 'project',
        nameWithOwner,
        description: null,
        isPrivate: false,
        isArchived: false,
        defaultBranch: null,
        pushedAt: null,
        url: `https://github.com/${nameWithOwner}`,
        localPath: `${reposRoot}/${nameWithOwner}`,
        isCloned: false
      }
    ]
  }
  const pendingRepoList = Promise.withResolvers<typeof repoList>()
  const listRepos = vi.fn(() => pendingRepoList.promise)
  vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
    if (route === 'plugin.list') return [{ id: 'builtin.github', installState: 'installed-enabled' }]
    if (route === 'plugin.rpc.call') return { ok: true, data: await listRepos() }
    if (route === 'plugin.rpc.cancel') return { cancelled: true }
    if (route === 'plugin.host.call') return { ok: true, data: [] }
    if (route === 'ai.agent.workspace.get_create_defaults') {
      return { defaultProjectsDir: '/tmp/projects', gitAvailable: true }
    }
    throw new Error(`Unexpected IPC route: ${route}`)
  })

  const view = render(<CherryPluginUiHostProvider registry={registry}>{null}</CherryPluginUiHostProvider>)
  await waitFor(() => expect(i18n.hasResourceBundle('en-US', 'plugin:builtin.github')).toBe(true))
  view.rerender(
    <CherryPluginUiHostProvider registry={registry}>
      <WorkspaceCreateDialog
        open
        onOpenChange={vi.fn()}
        onCreated={vi.fn()}
        registry={registry}
        initialDraft={{
          sourceKey: 'builtin.github:github-repo',
          sourceFormState: { nameWithOwner },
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
  expect(await screen.findByRole('option', { name: nameWithOwner })).toHaveAttribute('aria-selected', 'true')
  await waitFor(() => expect(create).toBeEnabled())
  const panel = () => within(screen.getByRole('tabpanel', githubTab))
  await user.type(panel().getByRole('textbox'), 'octo')
  await user.click(screen.getByRole('tab', { name: 'Empty project' }))
  expect(create).toBeDisabled()
  await user.click(screen.getByRole('tab', githubTab))
  expect(panel().getByRole('textbox')).toHaveValue('octo')
  expect(panel().getByRole('option', { name: nameWithOwner })).toHaveAttribute('aria-selected', 'true')
  expect(listRepos).toHaveBeenCalledTimes(1)
})

it('rejects filesystem root selection in the local folder tab and never registers it', async () => {
  await i18n.changeLanguage('en-US')
  const user = userEvent.setup()
  const registry = new UiPluginRegistry()
  const request = vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
    if (route === 'file.select_folder') return '/'
    throw new Error(`Unexpected IPC route: ${route}`)
  })

  render(
    <CherryPluginUiHostProvider registry={registry}>
      <WorkspaceCreateDialog open onOpenChange={vi.fn()} onCreated={vi.fn()} registry={registry} />
    </CherryPluginUiHostProvider>
  )

  await user.click(screen.getByRole('button', { name: 'Select Folder' }))

  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('/')
  expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled()
  expect(request.mock.calls.some(([route]) => route === 'ai.agent.workspace.register')).toBe(false)
})
