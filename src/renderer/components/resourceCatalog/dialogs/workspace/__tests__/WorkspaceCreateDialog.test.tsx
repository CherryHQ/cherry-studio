import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { afterEach, expect, it, vi } from 'vitest'

import { CherryPluginUiHostProvider } from '@renderer/components/plugins/CherryPluginUiHostProvider'
import { ipcApi } from '@renderer/ipc'
import { UiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'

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
