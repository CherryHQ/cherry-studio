import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { useState } from 'react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'

import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import en from '@renderer/i18n/locales/en-us.json'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type { ProjectScope } from '@shared/data/api/schemas/personalAssistant'
import type { DataRequest, DataResponse } from '@shared/data/api/types'

import { ProjectScopePicker, ProjectSettings } from '../ProjectSettings'
import { useProjectScopes } from '../useProjectScopes'
import {
  commandReply,
  commandRequest,
  dataCalls,
  dataReply,
  dataRequest,
  emitDataChange,
  missingFixture
} from './personalAssistantTransport'

vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useDataApi')
vi.mock('@data/DataApiService', async (importActual) => {
  const { installPersonalAssistantTransport } = await import('./personalAssistantTransport')
  installPersonalAssistantTransport()
  return importActual()
})
vi.mock('@renderer/components/PromptEditorField', () => ({
  PromptEditorField: ({
    editorLabel,
    disabled,
    value,
    onChange
  }: {
    editorLabel: string
    disabled: boolean
    value: string
    onChange: (value: string) => void
  }) => (
    <textarea
      aria-label={editorLabel}
      disabled={disabled}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  )
}))

const i18n = createInstance()
beforeAll(async () => {
  HTMLElement.prototype.hasPointerCapture ??= () => false
  HTMLElement.prototype.setPointerCapture ??= () => {}
  HTMLElement.prototype.releasePointerCapture ??= () => {}
  HTMLElement.prototype.scrollIntoView ??= () => {}
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
})
afterEach(() => {
  vi.restoreAllMocks()
  dataRequest.mockReset()
  commandRequest.mockReset()
})

const scope = (workspaceId: string, patch: Partial<ProjectScope> = {}): ProjectScope => ({
  workspaceId,
  name: 'Reports',
  instructions: '',
  state: 'active',
  revision: 1,
  binding: 'unbound',
  managed: false,
  ...patch
})

const workspace = (id: string, path: string): AgentWorkspaceEntity => ({
  id,
  path,
  name: 'Reports',
  type: 'user',
  orderKey: id,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z'
})

function setup(projects: ProjectScope[] = [], workspaces: AgentWorkspaceEntity[] = [], workspaceId?: string) {
  const reads: Record<string, unknown> = { '/pa/scopes': projects, '/agent-workspaces': workspaces }
  const write = vi.fn<(req: DataRequest) => DataResponse>()
  dataRequest.mockImplementation(async (req) =>
    req.method === 'GET' && req.path in reads ? dataReply(req.id, reads[req.path]) : (write(req) ?? missingFixture(req))
  )
  const request = commandRequest.mockImplementation(async (route) => {
    throw new Error('Unexpected IPC ' + route)
  })
  const onSaved = vi.fn()
  function Host() {
    const [open, setOpen] = useState(true)
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Open settings
        </button>
        <ProjectSettings workspaceId={workspaceId} open={open} onOpenChange={setOpen} onSaved={onSaved} />
      </>
    )
  }
  const { Wrapper } = createSWRTestWrapper()
  render(
    <I18nextProvider i18n={i18n}>
      <Wrapper>
        <Host />
      </Wrapper>
    </I18nextProvider>
  )
  return { reads, request, write, onSaved, user: userEvent.setup() }
}

it('retries an unconfirmed creation with the same operation key across reopening and gives another name its own key', async () => {
  const { request, reads, onSaved, user } = setup()
  const first = scope('managed-a', { name: 'Invoices', managed: true })
  const second = scope('managed-b', { name: 'Receipts', managed: true })
  request.mockImplementationOnce(async () => {
    reads['/pa/scopes'] = [first]
    throw new Error('Reply was lost')
  })
  request.mockResolvedValueOnce(commandReply(first))
  request.mockResolvedValueOnce(commandReply(second))

  const create = () => screen.getByRole('button', { name: 'Create project' })
  await user.click(await screen.findByRole('button', { name: 'Create project' }))
  await user.type(screen.getByRole('textbox', { name: 'Name' }), ' Invoices ')
  await user.click(create())
  expect(await screen.findByRole('alert')).toHaveTextContent('may already have been created')
  await user.click(screen.getByRole('button', { name: 'Close' }))
  await user.click(await screen.findByRole('button', { name: 'Open settings' }))
  await user.click(create())
  expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue(' Invoices ')
  await user.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(first))
  const [[route, body]] = request.mock.calls
  expect(route).toBe('ai.personal_assistant.projects.create')
  expect(body).toEqual({ name: 'Invoices', operationKey: expect.any(String) })
  expect(request.mock.calls[1]).toEqual([route, body])

  await user.click(create())
  await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Receipts')
  await user.click(create())
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(second))
  expect(request.mock.calls[2]).toEqual([route, { name: 'Receipts', operationKey: expect.any(String) }])
  expect(request.mock.calls[2][1]).not.toMatchObject({ operationKey: (body as { operationKey: string }).operationKey })
  expect(dataCalls('POST')).toEqual([])
})

it('offers a workspace registered in another view when the picker reopens', async () => {
  const { user, reads } = setup()
  const openPicker = async () => {
    await user.click(await screen.findByRole('button', { name: 'Use an existing workspace' }))
    return screen.findByRole('combobox', { name: 'Select work directory' })
  }
  expect(await openPicker()).toBeDisabled()
  await user.click(screen.getByRole('button', { name: 'Close' }))
  reads['/agent-workspaces'] = [workspace('reports', '/tmp/registered/Reports')]
  await user.click(screen.getByRole('button', { name: 'Open settings' }))
  const picker = await openPicker()
  await waitFor(() => expect(picker).toBeEnabled())
  await user.click(picker)
  expect(await screen.findByRole('option', { name: /Reports/ })).toBeVisible()
  expect(dataCalls('POST')).toEqual([])
})

it('registers only a folder returned by the picker and enables it by workspace id after explicit confirmation', async () => {
  const registered = workspace('external-folder', '/tmp/financial/Reports')
  const other = workspace('other', '/tmp/production/Reports')
  const project = scope(registered.id)
  const { request, reads, write, onSaved, user } = setup([], [other])
  request.mockResolvedValueOnce(commandReply(null))
  request.mockResolvedValueOnce(commandReply(registered.path))
  request.mockImplementationOnce(async () => {
    reads['/agent-workspaces'] = [other, registered]
    return commandReply(registered)
  })
  write.mockImplementation(({ id }) => {
    reads['/pa/scopes'] = [project]
    return dataReply(id, project)
  })

  await user.click(await screen.findByRole('button', { name: 'Use an existing workspace' }))
  const choose = screen.getByRole('button', { name: 'Choose a folder' })
  await user.click(choose)
  await waitFor(() => expect(choose).toBeEnabled())
  expect(request.mock.calls).toEqual([['file.select_folder', { canCreateDirectory: false }]])
  await user.click(choose)
  const enable = screen.getByRole('button', { name: 'Enable project' })
  await waitFor(() => expect(enable).toBeEnabled())
  expect(request.mock.calls).toEqual([
    ['file.select_folder', { canCreateDirectory: false }],
    ['file.select_folder', { canCreateDirectory: false }],
    ['ai.agent.workspace.register', { path: registered.path }]
  ])
  expect(dataCalls('POST')).toEqual([])
  await user.click(enable)
  expect(dataCalls('POST')).toEqual([
    expect.objectContaining({ path: '/pa/projects', body: { workspaceId: registered.id } })
  ])
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(project))
})

it('protects a draft from a conflicting write and keeps concurrent changes to fields the user did not edit', async () => {
  const base = scope('reports')
  const published = { ...base, name: 'Shared Reports', instructions: 'Server notes', revision: 2 }
  const final = { ...published, instructions: 'My instructions', revision: 3 }
  const { reads, onSaved, user, request, write } = setup([base], [], base.workspaceId)
  write
    .mockImplementationOnce(({ id }) => {
      reads['/pa/scopes'] = [published]
      return { id, status: 409, error: DataApiErrorFactory.conflict('Project changed').toJSON() }
    })
    .mockImplementationOnce(({ id }) => {
      reads['/pa/scopes'] = [final]
      return dataReply(id, final)
    })

  const instructions = await screen.findByRole('textbox', { name: 'Project instructions' })
  await user.type(instructions, 'My instructions')
  const save = screen.getByRole('button', { name: 'Save' })
  await user.click(save)
  const conflict = await screen.findByRole('alert')
  expect(conflict).toHaveTextContent('Review the latest settings before saving')
  expect(await within(conflict).findByText('Shared Reports')).toBeVisible()
  expect(within(conflict).getByText('Server notes')).toBeVisible()
  expect(instructions).toHaveValue('My instructions')
  expect(save).toBeDisabled()
  expect(dataCalls('PUT')).toHaveLength(1)
  expect(dataCalls('PUT').at(-1)).toMatchObject({
    path: '/pa/projects/reports',
    body: { expectedRevision: 1, instructions: 'My instructions' }
  })

  await user.click(within(conflict).getByRole('button', { name: 'Keep my edits' }))
  expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Shared Reports')
  expect(dataCalls('PUT')).toHaveLength(1)
  await user.click(save)
  expect(dataCalls('PUT').at(-1)).toMatchObject({
    path: '/pa/projects/reports',
    body: { expectedRevision: 2, instructions: 'My instructions' }
  })
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(final))
  expect(request).not.toHaveBeenCalled()
})

it('pauses, archives and restores the selected same-name project by its original workspace id', async () => {
  const first = scope('north-12345678')
  const second = scope('south-87654321', { binding: 'needs_repair' })
  const { reads, request, onSaved, user, write } = setup([first, second])
  let stored = second
  write.mockImplementation(({ id, body }) => {
    stored = { ...stored, state: (body as Pick<ProjectScope, 'state'>).state, revision: stored.revision + 1 }
    reads['/pa/scopes'] = [first, stored]
    return dataReply(id, stored)
  })

  const dialog = await screen.findByRole('dialog', { name: 'Project settings' })
  await user.click(await within(dialog).findByRole('button', { name: /Reports · #87654321/ }))
  expect(within(dialog).getByText(/assistant connection needs repair/)).toBeVisible()
  await user.click(within(dialog).getByRole('button', { name: 'Pause' }))
  await within(dialog).findByRole('button', { name: 'Resume' })
  await user.click(within(dialog).getByRole('button', { name: 'Archive' }))
  await within(dialog).findByRole('button', { name: 'Restore' })
  await user.click(within(dialog).getByRole('button', { name: 'Restore' }))
  await waitFor(() => expect(onSaved).toHaveBeenLastCalledWith({ ...second, revision: 4 }))

  expect(dataCalls('PUT').map(({ path, body }) => [path, body])).toEqual([
    ['/pa/projects/south-87654321', { expectedRevision: 1, state: 'paused' }],
    ['/pa/projects/south-87654321', { expectedRevision: 2, state: 'archived' }],
    ['/pa/projects/south-87654321', { expectedRevision: 3, state: 'active' }]
  ])
  expect(request).not.toHaveBeenCalled()
  expect(dataCalls('DELETE')).toEqual([])
  expect(dataCalls('POST')).toEqual([])
})

it('keeps a removed selection visible until the user explicitly clears it', async () => {
  const project = scope('reports')
  let projects = [project]
  dataRequest.mockImplementation(async ({ id }) => dataReply(id, projects))
  const change = vi.fn()
  function Host() {
    const { projects } = useProjectScopes()
    const [workspaceId, select] = useState<string | undefined>(project.workspaceId)
    return (
      <ProjectScopePicker
        projects={projects}
        workspaceId={workspaceId}
        onChange={(id) => {
          change(id)
          select(id)
        }}
      />
    )
  }

  const { Wrapper } = createSWRTestWrapper()
  render(
    <I18nextProvider i18n={i18n}>
      <Wrapper>
        <Host />
      </Wrapper>
    </I18nextProvider>
  )
  const picker = screen.getByRole('combobox', { name: 'Project scope' })
  await waitFor(() => expect(picker).toHaveTextContent('Reports'))
  projects = []
  act(() => emitDataChange({ endpoint: '/pa/scopes', kind: 'membership' }))
  await waitFor(() => expect(picker).toHaveTextContent('Project unavailable'))
  expect(change).not.toHaveBeenCalled()
  const user = userEvent.setup()
  await user.click(picker)
  await user.click(await screen.findByRole('option', { name: 'No project selected' }))
  expect(picker).toHaveTextContent('No project selected')
  expect(change).toHaveBeenCalledExactlyOnceWith(undefined)
})
