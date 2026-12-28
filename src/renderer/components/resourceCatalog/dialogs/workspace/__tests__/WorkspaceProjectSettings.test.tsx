import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'

import { dataApiService } from '@renderer/data/DataApiService'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import en from '@renderer/i18n/locales/en-us.json'
import { ipcApi } from '@renderer/ipc'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { ProjectScope } from '@shared/data/api/schemas/personalAssistant'

import { WorkspaceEditDialog } from '../WorkspaceEditDialog'

vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useDataApi')

const i18n = createInstance()
beforeAll(async () => {
  HTMLElement.prototype.scrollIntoView ??= () => {}
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const project: ProjectScope = {
  workspaceId: 'ws-a',
  name: 'Reports',
  instructions: 'Use CSV',
  state: 'active',
  revision: 4,
  binding: 'unbound',
  managed: false
}

async function openSettings(scopes: ProjectScope[], setup?: () => void) {
  const user = userEvent.setup()
  const onSubmit = vi.fn().mockResolvedValue(true)
  const onOpenChange = vi.fn()
  MockDataApiUtils.resetMocks()
  MockDataApiUtils.setCustomResponse('/pa/scopes', 'GET', scopes)
  MockDataApiUtils.setCustomResponse('/pa/projects/ws-a', 'PUT', project)
  setup?.()
  const { Wrapper } = createSWRTestWrapper()
  render(
    <I18nextProvider i18n={i18n}>
      <WorkspaceEditDialog
        open
        initialName="Reports"
        initialIcon={null}
        workspaceId="ws-a"
        workspacePath="/reports"
        onOpenChange={onOpenChange}
        onSubmit={onSubmit}
      />
    </I18nextProvider>,
    { wrapper: Wrapper }
  )
  const instructions = await screen.findByRole('textbox', { name: 'Project instructions' })
  const name = screen.getByRole('textbox', { name: 'Project name' })
  const save = screen.getByRole('button', { name: 'Save' })
  return { user, instructions, name, save, onSubmit, onOpenChange }
}

it('does not create a project or a coordinator on open, blank instructions or ordinary rename', async () => {
  const { user, instructions, name, save, onSubmit } = await openSettings([])
  await user.type(instructions, '  ')
  expect(save).toBeDisabled()
  await user.type(name, ' 2026')
  await user.click(save)
  expect(onSubmit).toHaveBeenCalledWith({ name: 'Reports 2026' })
  expect(dataApiService.put).not.toHaveBeenCalled()
  expect(dataApiService.post).not.toHaveBeenCalled()
})

it('saves the first instructions with a simultaneous rename in one conditional write', async () => {
  const { user, instructions, name, save, onSubmit, onOpenChange } = await openSettings([
    { ...project, workspaceId: 'other' }
  ])
  await user.type(name, ' 2026')
  await user.type(instructions, 'Use CSV')
  await user.click(save)
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  expect(dataApiService.put).toHaveBeenCalledWith(
    '/pa/projects/ws-a',
    expect.objectContaining({
      body: { expectedRevision: 0, name: 'Reports 2026', instructions: 'Use CSV' }
    })
  )
  expect(onSubmit).not.toHaveBeenCalled()
  expect(dataApiService.post).not.toHaveBeenCalled()
})

it.each([
  ['active', 'Pause', 'paused'],
  ['paused', 'Resume', 'active'],
  ['paused', 'Archive', 'archived'],
  ['archived', 'Restore', 'active']
] as const)('changes a %s project via %s only on save', async (state, action, next) => {
  const { user, save } = await openSettings([{ ...project, state }])
  await user.click(screen.getByRole('button', { name: action }))
  expect(dataApiService.put).not.toHaveBeenCalled()
  await user.click(save)
  expect(dataApiService.put).toHaveBeenCalledWith(
    '/pa/projects/ws-a',
    expect.objectContaining({
      body: { expectedRevision: 4, state: next }
    })
  )
})

it('keeps an outdated draft for review and preserves another window’s pause and rename on explicit retry', async () => {
  const { user, instructions, name, save, onOpenChange } = await openSettings([project])
  await user.type(instructions, ' only')
  MockDataApiUtils.setCustomResponse('/pa/scopes', 'GET', [
    { ...project, state: 'paused', name: 'Expenses', instructions: 'Use PDF', revision: 5 }
  ])
  vi.mocked(dataApiService.put).mockRejectedValueOnce(DataApiErrorFactory.conflict('Changed', 'Project'))
  await user.click(save)
  const keep = await screen.findByRole('button', { name: 'Keep my edits' })
  expect(screen.getByRole('alert')).toHaveTextContent('Use PDF')
  expect(screen.getByRole('textbox', { name: 'Project instructions' })).toHaveValue('Use CSV only')
  expect(save).toBeDisabled()
  expect(onOpenChange).not.toHaveBeenCalled()
  await user.click(keep)
  expect(name).toHaveValue('Expenses')
  await user.click(save)
  expect(dataApiService.put).toHaveBeenLastCalledWith(
    '/pa/projects/ws-a',
    expect.objectContaining({
      body: { expectedRevision: 5, instructions: 'Use CSV only' }
    })
  )
})

it('restores a broken project binding inline without submitting or closing the dialog and clears the alert on refresh', async () => {
  const restoreBinding = { agentId: 'pa-ws-a', mainSessionId: 'session-ws-a' }
  let scopes: ProjectScope[] = [{ ...project, binding: 'needs_repair' }]
  const restoreSpy = vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
    if (route === 'ai.personal_assistant.restore_session') {
      scopes = [{ ...project, binding: 'bound' }]
      return restoreBinding
    }
    throw new Error(`Unexpected IPC request: ${route}`)
  })
  const { user, name, onSubmit, onOpenChange } = await openSettings(scopes, () => {
    vi.mocked(dataApiService.get).mockImplementation(async (path) => {
      if (path === '/pa/scopes') return scopes as never
      if (path === '/pa/scopes/binding-status') return { status: 'needs_repair', canRestore: true } as never
      throw new Error(`Unexpected GET request: ${path}`)
    })
  })

  // Dirty the form so a missing type="button" on recovery buttons would trigger dialog submission.
  await user.type(name, ' 2026')
  const alert = await screen.findByRole('alert')
  const restoreButton = await within(alert).findByRole('button', {
    name: en['personal_assistant.binding_recovery.restore']
  })
  await user.click(restoreButton)

  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  expect(restoreSpy).toHaveBeenCalledWith('ai.personal_assistant.restore_session', { workspaceId: 'ws-a' })
  expect(onSubmit).not.toHaveBeenCalled()
  expect(onOpenChange).not.toHaveBeenCalled()
  expect(dataApiService.put).not.toHaveBeenCalled()
})

it('saves a per-project permission mode override only on save without premature form submission', async () => {
  const { user, save, onOpenChange } = await openSettings([project])
  const group = screen.getByRole('group', { name: en['personal_assistant.project.permission_mode'] })
  const inheritBtn = within(group).getByRole('button', { name: en['personal_assistant.project.permission_inherit'] })
  const acceptEditsBtn = within(group).getByRole('button', {
    name: en['agent.settings.tooling.permissionMode.acceptEdits.title']
  })
  expect(inheritBtn).toHaveAttribute('aria-pressed', 'true')
  expect(save).toBeDisabled()

  await user.click(acceptEditsBtn)
  expect(acceptEditsBtn).toHaveAttribute('aria-pressed', 'true')
  expect(dataApiService.put).not.toHaveBeenCalled()
  expect(onOpenChange).not.toHaveBeenCalled()
  expect(save).toBeEnabled()

  await user.click(save)
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  expect(dataApiService.put).toHaveBeenCalledWith(
    '/pa/projects/ws-a',
    expect.objectContaining({
      body: { expectedRevision: 4, policyOverride: { permissionMode: 'acceptEdits' } }
    })
  )
})

it('sends null policyOverride when resetting to inherit without other overrides, and preserves mcps when present', async () => {
  const first = await openSettings([{ ...project, policyOverride: { permissionMode: 'auto' } }])
  const firstGroup = screen.getByRole('group', { name: en['personal_assistant.project.permission_mode'] })
  expect(
    within(firstGroup).getByRole('button', { name: en['agent.settings.tooling.permissionMode.auto.title'] })
  ).toHaveAttribute('aria-pressed', 'true')

  await first.user.click(
    within(firstGroup).getByRole('button', { name: en['personal_assistant.project.permission_inherit'] })
  )
  await first.user.click(first.save)
  await waitFor(() => expect(first.onOpenChange).toHaveBeenCalledWith(false))
  expect(dataApiService.put).toHaveBeenCalledWith(
    '/pa/projects/ws-a',
    expect.objectContaining({
      body: { expectedRevision: 4, policyOverride: null }
    })
  )

  cleanup()

  const second = await openSettings([{ ...project, policyOverride: { permissionMode: 'auto', mcps: ['mcp-1'] } }])
  const secondGroup = screen.getByRole('group', { name: en['personal_assistant.project.permission_mode'] })
  await second.user.click(
    within(secondGroup).getByRole('button', { name: en['personal_assistant.project.permission_inherit'] })
  )
  await second.user.click(second.save)
  await waitFor(() => expect(second.onOpenChange).toHaveBeenCalledWith(false))
  expect(dataApiService.put).toHaveBeenCalledWith(
    '/pa/projects/ws-a',
    expect.objectContaining({
      body: { expectedRevision: 4, policyOverride: { mcps: ['mcp-1'] } }
    })
  )
})
