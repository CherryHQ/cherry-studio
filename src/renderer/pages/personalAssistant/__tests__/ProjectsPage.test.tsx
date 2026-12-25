import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'
import { OPEN_MAIN_ROUTE_EVENT, type OpenMainRouteEvent } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { DataResponse } from '@shared/data/api/types'

import { commandReply, commandRequest, dataReply, emitDataChange } from './personalAssistantTransport'
import { alpha, alphaWork, beta, broken, startProjects } from './projectsTestFixture'

vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useDataApi')
vi.mock('@data/DataApiService', async (importActual) => {
  const { installPersonalAssistantTransport } = await import('./personalAssistantTransport')
  installPersonalAssistantTransport()
  return importActual()
})

it('only opens fixed project conversations explicitly and drops a late response from another project', async () => {
  const late = Promise.withResolvers<DataResponse>()
  let waiting = false
  let lateId = ''
  const page = await startProjects(`/app/projects?workspaceId=${alpha.workspaceId}&view=overview`, async (req) => {
    if (req.path === '/pa/conversation' && req.params?.coordinatorWorkspaceId === alpha.workspaceId && !waiting) {
      waiting = true
      lateId = req.id
      return late.promise
    }
    return undefined
  })
  expect(await screen.findByText('Alpha only worker')).toBeVisible()
  expect(page.ensures()).toEqual([])
  await page.user.click(screen.getByRole('link', { name: 'Conversation' }))
  await waitFor(() => expect(waiting).toBe(true))
  await page.user.click(screen.getByRole('link', { name: 'Reports · #87654321' }))
  expect(await screen.findByText('Beta fixed history')).toBeVisible()
  expect(await screen.findByRole('textbox', { name: en['personal_assistant.input.placeholder'] })).toBeEnabled()
  expect(await screen.findByRole('button', { name: /Test model/ })).toBeEnabled()
  expect(
    screen.queryByRole('button', { name: en['personal_assistant.input.link_workspace_file'] })
  ).not.toBeInTheDocument()
  expect(screen.getByText(en['personal_assistant.model.all'])).toBeVisible()
  await act(async () => {
    late.resolve(
      dataReply(lateId, {
        entries: [{ id: 'late', kind: 'answer', text: 'Late alpha secret', attachments: [], createdAt: 2 }],
        work: []
      })
    )
    await late.promise
  })
  expect(screen.queryByText('Late alpha secret')).not.toBeInTheDocument()
  await page.user.click(screen.getByRole('link', { name: 'Reports · #12345678' }))
  expect(await screen.findByText('Alpha fixed history')).toBeVisible()
  expect(screen.queryByText('Beta fixed history')).not.toBeInTheDocument()
  expect(page.ensures().map(({ body }) => body)).toEqual([
    { workspaceId: alpha.workspaceId },
    { workspaceId: beta.workspaceId },
    { workspaceId: alpha.workspaceId }
  ])
  expect(page.requests.filter(({ path }) => path === '/agents/agent-alpha').length).toBeGreaterThan(0)
  expect(commandRequest).toHaveBeenCalledWith('ai.personal_assistant.approvals.list', {
    coordinatorWorkspaceId: beta.workspaceId
  })
})

it('keeps the project editor active and sends only the chosen worker’s answer across updates', async () => {
  let notify!: () => void
  using events = vi.spyOn(window.api.ipcApi, 'on')
  events.mockImplementation((name, callback) => {
    if (name === 'ai.personal_assistant.approvals.changed') notify = () => callback(undefined)
    return () => {}
  })
  const coordinatorWorkspaceId = beta.workspaceId
  const page = await startProjects(`/app/projects?workspaceId=${coordinatorWorkspaceId}&view=conversation`)
  await page.type('Independent message')
  const editor = screen.getByRole('textbox', { name: en['personal_assistant.input.placeholder'] })
  const selection = window.getSelection()!
  selection.selectAllChildren(editor)
  // Synchronize ProseMirror with the DOM selection before the next approval arrives.
  fireEvent(document, new Event('selectionchange'))
  expect(selection.toString()).toBe('Independent message')
  const question = (approvalId: string, createdAt: number) => ({
    approvalId,
    createdAt,
    source: { workTitle: approvalId, agentName: 'Writer' },
    preview: {
      kind: 'question',
      questions: [
        {
          question: 'Format?',
          header: 'Format',
          multiSelect: false,
          options: [
            { label: 'PDF', description: 'For print' },
            { label: 'HTML', description: 'For web' }
          ]
        }
      ]
    }
  })
  const first = question('Report', 10)
  const second = question('Appendix', 20)
  let requests = [first]
  commandRequest.mockImplementation(async (route) => {
    if (route === 'ai.personal_assistant.approvals.list') return commandReply(requests)
    if (route === 'ai.personal_assistant.submit') return commandReply({ mode: 'accepted' })
    if (route === 'ai.personal_assistant.approvals.respond') {
      requests = [first]
      return commandReply({ ok: true })
    }
    throw new Error('Unexpected command ' + route)
  })
  act(notify)
  const reportCard = await screen.findByRole('region', { name: en['agent.askUserQuestion.title'] })
  const log = screen.getByRole('log')
  expect(log).toContainElement(reportCard)
  const report = within(reportCard)
  expect(report.getByText('Report')).toBeVisible()
  expect(editor).toHaveFocus()
  expect(selection.toString()).toBe('Independent message')
  await page.user.keyboard('{Enter}')
  await waitFor(() =>
    expect(page.sends()).toEqual([
      { coordinatorWorkspaceId, userMessageParts: [{ type: 'text', text: 'Independent message' }] }
    ])
  )

  await page.user.type(report.getByRole('textbox'), 'Spreadsheet')
  await page.user.click(report.getByRole('button', { expanded: true }))
  await page.type('Continue writing')
  fireEvent.compositionStart(editor)
  requests = [second, first]
  act(notify)
  expect(log).toContainElement(await screen.findByText('Appendix'))
  expect(editor).toHaveFocus()
  fireEvent.keyDown(editor, { key: 'Enter', isComposing: true })
  fireEvent.compositionEnd(editor)
  expect(editor).toHaveTextContent('Continue writing')
  expect(report.getByRole('button', { expanded: false })).toBeVisible()
  const answer = screen.getByRole('textbox', { name: en['agent.askUserQuestion.customPlaceholder'] })
  expect(answer).toHaveValue('')
  await page.user.type(answer, 'Landscape')
  await page.user.click(screen.getByRole('button', { name: /PDF/ }))
  expect(commandRequest).toHaveBeenCalledWith('ai.personal_assistant.approvals.respond', {
    approvalId: 'Appendix',
    coordinatorWorkspaceId,
    approved: true,
    updatedInput: expect.objectContaining({
      answers: { 'Format?': 'PDF' },
      annotations: { 'Format?': { notes: 'Landscape' } }
    })
  })
  await waitFor(() => expect(screen.queryByText('Appendix')).not.toBeInTheDocument())
  await page.user.click(report.getByRole('button', { expanded: false }))
  expect(report.getByRole('textbox')).toHaveValue('Spreadsheet')
  expect(page.sends()).toHaveLength(1)
})

it('offers whole-library backup recovery when a damaged project binding cannot be recovered', async () => {
  const page = await startProjects(`/app/projects?workspaceId=${broken.workspaceId}&view=conversation`, async (req) => {
    if (req.path === '/pa/scopes/binding-status')
      return dataReply(req.id, { status: 'needs_repair', canRestore: false })
    return undefined
  })
  expect(await screen.findByText(/assistant connection needs repair/)).toBeVisible()
  expect(await screen.findByText(en['restore.content'])).toBeVisible()
  expect(screen.getByText(en['personal_assistant.binding_recovery.backup_help'])).toBeVisible()
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Restore original conversation' })).not.toBeInTheDocument()
  await page.user.click(screen.getByRole('button', { name: 'Check again' }))
  await waitFor(() => expect(page.requests.filter(({ path }) => path === '/pa/scopes/binding-status')).toHaveLength(2))
  expect(page.requests.filter(({ path }) => path === '/pa/scopes/binding-status')).toEqual(
    expect.arrayContaining([expect.objectContaining({ method: 'GET', params: { workspaceId: broken.workspaceId } })])
  )
  const navigation = vi.fn((event: Event) => event.preventDefault())
  window.addEventListener(OPEN_MAIN_ROUTE_EVENT, navigation, { once: true })
  await page.user.click(await screen.findByRole('button', { name: 'Open backup settings' }))
  expect(navigation).toHaveBeenCalledWith(expect.objectContaining({ detail: { path: '/settings/data?panel=data' } }))
  expect(page.ensures()).toEqual([])
  expect(commandRequest).not.toHaveBeenCalledWith('ai.personal_assistant.restore_session', expect.anything())
  expect(page.sends()).toEqual([])
})

it('restores the original global conversation only after explicit user action', async () => {
  const binding = { agentId: 'agent-global', mainSessionId: 'fixed-global' }
  const page = await startProjects('/app/personal-assistant', async (req) => {
    if (req.path === '/pa/scopes/ensure')
      return {
        id: req.id,
        status: 409,
        error: DataApiErrorFactory.conflict('Invalid binding', 'Personal Assistant').toJSON()
      }
    if (req.path === '/pa/scopes/binding-status') return dataReply(req.id, { status: 'needs_repair', canRestore: true })
    return undefined
  })
  const command = commandRequest.getMockImplementation()!
  commandRequest.mockImplementation((route, input) =>
    route === 'ai.personal_assistant.restore_session' ? Promise.resolve(commandReply(binding)) : command(route, input)
  )
  expect(await screen.findByRole('button', { name: 'Restore original conversation' })).toBeEnabled()
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  await page.user.click(screen.getByRole('button', { name: 'Check again' }))
  await waitFor(() => expect(page.requests.filter(({ path }) => path === '/pa/scopes/binding-status')).toHaveLength(2))
  expect(commandRequest).not.toHaveBeenCalledWith('ai.personal_assistant.restore_session', expect.anything())
  await page.user.click(await screen.findByRole('button', { name: 'Restore original conversation' }))
  expect(await screen.findByText('Global fixed history')).toBeVisible()
  expect(await screen.findByRole('textbox', { name: en['personal_assistant.input.placeholder'] })).toBeEnabled()
  expect(commandRequest).toHaveBeenCalledWith('ai.personal_assistant.restore_session', {})
  expect(page.ensures()).toHaveLength(1)
  expect(page.sends()).toEqual([])
})

it('rechecks the original global binding after another window completes restoration', async () => {
  const binding = { agentId: 'agent-global', mainSessionId: 'fixed-global' }
  let restored = false
  const page = await startProjects('/app/personal-assistant', async (req) => {
    if (req.path === '/pa/scopes/ensure')
      return {
        id: req.id,
        status: 409,
        error: DataApiErrorFactory.conflict('Invalid binding', 'Personal Assistant').toJSON()
      }
    if (req.path === '/pa/scopes/binding-status')
      return dataReply(req.id, restored ? { status: 'bound', binding } : { status: 'needs_repair', canRestore: true })
    return undefined
  })
  expect(await screen.findByRole('button', { name: 'Restore original conversation' })).toBeEnabled()
  restored = true
  act(() => emitDataChange({ endpoint: '/pa/scopes', kind: 'projection' }))
  expect(await screen.findByText('Global fixed history')).toBeVisible()
  expect(await screen.findByRole('textbox', { name: en['personal_assistant.input.placeholder'] })).toBeEnabled()
  expect(page.ensures()).toHaveLength(1)
  expect(commandRequest).not.toHaveBeenCalledWith('ai.personal_assistant.restore_session', expect.anything())
  expect(page.sends()).toEqual([])
})

it('restores a damaged project without starting any coordinator or changing another project', async () => {
  let restored = false
  const binding = { agentId: 'agent-broken', mainSessionId: 'fixed-broken' }
  const page = await startProjects(`/app/projects?workspaceId=${broken.workspaceId}&view=overview`, async (req) => {
    if (req.path === '/pa/scopes/binding-status') return dataReply(req.id, { status: 'needs_repair', canRestore: true })
    if (req.path === '/pa/scopes' && restored) return dataReply(req.id, [alpha, beta, { ...broken, binding: 'bound' }])
    if (req.path === '/pa/scopes/ensure' && (req.body as { workspaceId?: string })?.workspaceId === broken.workspaceId)
      return dataReply(req.id, binding)
    return undefined
  })
  const command = commandRequest.getMockImplementation()!
  commandRequest.mockImplementation(async (route, input) => {
    if (route !== 'ai.personal_assistant.restore_session') return command(route, input)
    restored = true
    emitDataChange({ endpoint: '/pa/scopes', kind: 'projection', entityIds: [broken.workspaceId] })
    return commandReply(binding)
  })
  await page.user.click(await screen.findByRole('button', { name: 'Restore original conversation' }))
  expect(await screen.findByRole('link', { name: 'Conversation' })).toBeVisible()
  expect(page.ensures()).toEqual([])
  expect(commandRequest).toHaveBeenCalledWith('ai.personal_assistant.restore_session', {
    workspaceId: broken.workspaceId
  })
  expect(page.sends()).toEqual([])
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  await page.user.click(screen.getByRole('link', { name: 'Conversation' }))
  expect(await screen.findByRole('textbox', { name: en['personal_assistant.input.placeholder'] })).toBeEnabled()
  expect(page.ensures()).toEqual([expect.objectContaining({ body: { workspaceId: broken.workspaceId } })])
})

it('archives and restores from project settings without starting a coordinator', async () => {
  const page = await startProjects(`/app/projects?workspaceId=${alpha.workspaceId}&view=overview`)
  await page.user.click(await screen.findByRole('button', { name: 'Project settings' }))
  const settings = await screen.findByRole('dialog', { name: 'Project settings' })
  await page.user.click(await within(settings).findByRole('button', { name: 'Archive' }))
  expect(await within(settings).findByRole('button', { name: 'Restore' })).toBeEnabled()
  await page.user.click(within(settings).getByRole('button', { name: 'Restore' }))
  expect(await within(settings).findByRole('button', { name: 'Archive' })).toBeEnabled()
  expect(page.requests.filter(({ method }) => method === 'PUT').map(({ body }) => body)).toEqual([
    { expectedRevision: 1, state: 'archived' },
    { expectedRevision: 2, state: 'active' }
  ])
  expect(page.ensures()).toEqual([])
  expect(page.projects[0].workspaceId).toBe(alpha.workspaceId)
  const before = page.requests.length
  act(() => emitDataChange({ endpoint: '/pa/scopes', kind: 'projection' }))
  await waitFor(() =>
    expect(page.requests.slice(before)).toContainEqual(expect.objectContaining({ path: '/pa/scopes', method: 'GET' }))
  )
  expect(page.ensures()).toEqual([])
})

it('revalidates project message attachments against the same entry in the same coordinator scope', async () => {
  const attachment = {
    fileEntryId: 'scoped-file',
    name: 'Project report.pdf',
    mediaType: 'application/pdf',
    position: 1
  }
  const entry = { id: 'scoped-reply', kind: 'answer', text: 'Scoped reply', attachments: [attachment], createdAt: 1 }
  let published = true
  const page = await startProjects(`/app/projects?workspaceId=${beta.workspaceId}&view=conversation`, async (req) => {
    if (req.path !== '/pa/conversation' || req.params?.coordinatorWorkspaceId !== beta.workspaceId) return undefined
    return dataReply(req.id, { entries: published ? [entry] : [{ ...entry, id: 'other-reply' }], work: [] })
  })
  const file = await screen.findByRole('button', { name: /Project report.pdf/ })
  published = false
  await page.user.click(file)
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith(en['personal_assistant.file_unavailable']))
  expect(page.requests.filter(({ path }) => path === '/pa/conversation').map(({ params }) => params)).toEqual([
    { coordinatorWorkspaceId: beta.workspaceId },
    { coordinatorWorkspaceId: beta.workspaceId }
  ])
  expect(commandRequest).not.toHaveBeenCalledWith('file.get_physical_path', expect.anything())
})

it('sends an explicit next-turn input to the selected project without changing ordinary send', async () => {
  const page = await startProjects(`/app/projects?workspaceId=${beta.workspaceId}&view=conversation`)
  await page.type('Separate the invoices')
  await page.user.click(screen.getByRole('button', { name: en['personal_assistant.input.send_next_turn'] }))
  await waitFor(() =>
    expect(page.sends()).toEqual([
      {
        coordinatorWorkspaceId: beta.workspaceId,
        followUp: true,
        userMessageParts: [{ type: 'text', text: 'Separate the invoices' }]
      }
    ])
  )
  await page.type('Check the latest invoice')
  await page.user.click(screen.getByRole('button', { name: en['chat.input.send'] }))
  await waitFor(() =>
    expect(page.sends()[1]).toEqual({
      coordinatorWorkspaceId: beta.workspaceId,
      userMessageParts: [{ type: 'text', text: 'Check the latest invoice' }]
    })
  )
  expect(page.ensures()).toHaveLength(1)
})

it('lets a fixed project with no model become usable without changing its binding', async () => {
  MockUsePreferenceUtils.setPreferenceValue('feature.personal_assistant.model_id', '')
  const page = await startProjects(`/app/projects?workspaceId=${beta.workspaceId}`, async (req) => {
    if (req.path !== '/agents/agent-beta') return
    return dataReply(req.id, {
      id: 'agent-beta',
      name: 'Coordinator',
      type: 'pi-durable',
      model: 'p::legacy',
      configuration: {}
    })
  })
  expect(await screen.findByText(en['personal_assistant.model_required'])).toBeVisible()
  expect(screen.getByRole('button', { name: en['personal_assistant.select_model'] })).toBeEnabled()
  MockUsePreferenceUtils.setPreferenceValue('feature.personal_assistant.model_id', 'p::m')
  act(() => emitDataChange({ endpoint: '/pa/conversation' }))
  await waitFor(() => expect(screen.queryByText(en['personal_assistant.model_required'])).not.toBeInTheDocument())
  await page.type('Use this project')
  await page.user.click(screen.getByRole('button', { name: en['chat.input.send'] }))
  await waitFor(() =>
    expect(page.sends()).toEqual([
      {
        coordinatorWorkspaceId: beta.workspaceId,
        userMessageParts: [{ type: 'text', text: 'Use this project' }]
      }
    ])
  )
  expect(page.ensures().map((req) => req.body)).toEqual([{ workspaceId: beta.workspaceId }])
})

it('keeps unavailable scheduling out of an unbound project overview', async () => {
  const page = await startProjects(`/app/projects?workspaceId=${alpha.workspaceId}&view=overview`, async (req) => {
    if (req.path === '/pa/scopes') return dataReply(req.id, [{ ...alpha, schedulingEnabled: undefined }])
    return undefined
  })
  expect(await screen.findByText('Alpha only worker')).toBeVisible()
  expect(screen.queryByRole('region', { name: en['personal_assistant.plan.list'] })).not.toBeInTheDocument()
  expect(page.requests.some((req) => req.path === '/pa/schedules')).toBe(false)
  expect(page.ensures()).toEqual([])
})

const button = { elements: [{ id: 'go', type: 'Button', props: { label: 'Compare totals', message: 'Compare Q1' } }] }

it('keeps the declared order, opens approved routes and sends a historical button to its original project', async () => {
  const note = { kind: 'answer', replyGroupId: 'intro', createdAt: 10, text: '', attachments: [] }
  const report = { fileEntryId: 'report', name: 'Annual.pdf', mediaType: 'application/pdf' }
  const page = await startProjects('/app/personal-assistant', async (req) => {
    if (req.path !== '/pa/conversation') return
    return dataReply(req.id, {
      entries: [
        { ...note, id: 'intro', text: '**Summary**' },
        { ...note, id: 'chart', createdAt: 30, workspaceId: beta.workspaceId, genUi: button },
        { ...note, id: 'repeated', createdAt: 20, text: '**Summary**' },
        { ...note, id: 'end', createdAt: 20, text: 'Final figures', attachments: [report] },
        { ...note, id: 'link', navigation: { path: '/settings/provider', query: { id: 'a & b' } } }
      ],
      work: [{ ...alphaWork, artifacts: [report] }]
    })
  })
  const log = await screen.findByRole('log')
  expect(log).toHaveTextContent(/Summary\s*Compare totals\s*Summary.*Annual.pdf.*Final figures/)
  expect(within(log).getAllByRole('button', { name: /Annual.pdf/ })).toHaveLength(1)
  const navigate = vi.fn((event: Event) => event.preventDefault())
  window.addEventListener(OPEN_MAIN_ROUTE_EVENT, navigate, { once: true })
  await page.user.click(within(log).getByRole('button', { name: /Model Provider/ }))
  expect((navigate.mock.calls[0][0] as OpenMainRouteEvent).detail.path).toBe('/settings/provider?id=a+%26+b')

  await page.user.click(within(log).getByRole('button', { name: en['personal_assistant.work.continue'] }))
  await page.user.click(within(log).getByRole('button', { name: 'Compare totals' }))
  await waitFor(() =>
    expect(page.sends()).toEqual([
      { workspaceId: beta.workspaceId, userMessageParts: [{ type: 'text', text: 'Compare Q1' }] }
    ])
  )
  expect(screen.getByRole('button', { name: en['personal_assistant.work.remove'] })).toBeEnabled()
})

it('uses the Session long-message preference and remembers changes only in the original project', async () => {
  MockUsePreferenceUtils.setPreferenceValue('chat.message.user_content.default_expanded', true)
  const page = await startProjects(`/app/projects?workspaceId=${alpha.workspaceId}`, async (req) => {
    if (req.path !== '/pa/conversation') return
    const text = [req.params?.coordinatorWorkspaceId, 'two', 'three', 'four', 'five', 'last line'].join('\n')
    return dataReply(req.id, {
      entries: [{ id: 'long-request', kind: 'input', text, attachments: [], createdAt: 1 }],
      work: []
    })
  })
  const control = async (workspaceId: string) => {
    const log = within(await screen.findByRole('log'))
    await log.findByText(workspaceId, { exact: false })
    return log.getByRole('button', { name: /^(Expand|Collapse)$/ })
  }
  const first = await control(alpha.workspaceId)
  expect(first).toHaveAttribute('aria-expanded', 'true')
  await page.user.click(first)
  expect(first).toHaveAttribute('aria-expanded', 'false')
  await page.user.click(screen.getByRole('link', { name: 'Reports · #87654321' }))
  expect(await control(beta.workspaceId)).toHaveAttribute('aria-expanded', 'true')
  await page.user.click(screen.getByRole('link', { name: 'Reports · #12345678' }))
  expect(await control(alpha.workspaceId)).toHaveAttribute('aria-expanded', 'false')
})

it('restores a GenUI draft only in its original project even when entry IDs match', async () => {
  const genUi = {
    elements: [{ id: 'city', type: 'Input', props: { name: 'city', label: 'City' } }]
  }
  const page = await startProjects(`/app/projects?workspaceId=${alpha.workspaceId}`, async (req) => {
    if (req.path !== '/pa/conversation') return
    return dataReply(req.id, {
      entries: [{ id: 'same-entry', kind: 'answer', text: '', attachments: [], createdAt: 1, genUi }],
      work: []
    })
  })
  const city = () => screen.findByRole('textbox', { name: 'City' })
  await page.user.type(await city(), 'Oslo')
  await page.user.click(screen.getByRole('link', { name: 'Reports · #87654321' }))
  const secondCity = await city()
  expect(secondCity).toHaveValue('')
  await page.user.type(secondCity, 'Kyoto')
  await page.user.click(screen.getByRole('link', { name: 'Reports · #12345678' }))
  expect(await city()).toHaveValue('Oslo')
  expect(page.sends()).toEqual([])
})

it('submits only a still-visible GenUI button through its fixed coordinator', async () => {
  const entry = { id: 'choice', kind: 'answer', text: '', attachments: [], createdAt: 1, genUi: button }
  let published = true
  const page = await startProjects(`/app/projects?workspaceId=${beta.workspaceId}&view=conversation`, async (req) => {
    if (req.path !== '/pa/conversation' || req.params?.coordinatorWorkspaceId !== beta.workspaceId) return
    return dataReply(req.id, { entries: published ? [entry] : [], work: [] })
  })
  const choose = await screen.findByRole('button', { name: 'Compare totals' })
  await page.user.click(choose)
  await waitFor(() =>
    expect(page.sends()).toEqual([
      { coordinatorWorkspaceId: beta.workspaceId, userMessageParts: [{ type: 'text', text: 'Compare Q1' }] }
    ])
  )
  await waitFor(() => expect(choose).toBeEnabled())
  published = false
  await page.user.click(choose)
  await waitFor(() => expect(choose).not.toBeInTheDocument())
  expect(page.sends()).toHaveLength(1)
})

it('shows default working status, replaces completed activity in place, and falls back for multiline input or retry', async () => {
  const firstInput = { id: 'first-question', kind: 'input', text: 'Analyze', attachments: [], createdAt: 1 }
  const secondInput = { id: 'second-question', kind: 'input', text: 'Summarize', attachments: [], createdAt: 2 }
  let state = 'processing'
  let firstActivity: string | undefined
  let secondActivity: string | undefined
  await startProjects('/app/personal-assistant', async (req) => {
    if (req.path !== '/pa/conversation') return
    return dataReply(req.id, {
      entries: [
        { ...firstInput, state, activity: firstActivity },
        { ...secondInput, state, activity: secondActivity }
      ],
      work: []
    })
  })
  const logElement = await screen.findByRole('log')
  const status = await screen.findByRole('status', { name: en['personal_assistant.working'] })
  expect(status).toBeVisible()
  expect(screen.getAllByRole('status', { name: en['personal_assistant.working'] })).toHaveLength(1)
  expect(logElement).not.toContainElement(status)
  expect(status).toHaveTextContent(en['personal_assistant.working'])
  firstActivity = 'Earlier step'
  secondActivity = 'Checking data'
  act(() => emitDataChange({ endpoint: '/pa/conversation' }))
  expect(await screen.findByText('Checking data')).toBeVisible()
  expect(screen.queryByText('Earlier step')).not.toBeInTheDocument()
  expect(screen.getAllByRole('status', { name: en['personal_assistant.working'] })).toHaveLength(1)
  secondActivity = '核对周报'
  act(() => emitDataChange({ endpoint: '/pa/conversation' }))
  expect(await screen.findByText('核对周报')).toBeVisible()
  expect(screen.queryByText('Checking data')).not.toBeInTheDocument()
  secondActivity = 'too\nmany lines'
  act(() => emitDataChange({ endpoint: '/pa/conversation' }))
  await waitFor(() => expect(screen.queryByText('核对周报')).not.toBeInTheDocument())
  expect(screen.getByRole('status', { name: en['personal_assistant.working'] })).toHaveTextContent(
    en['personal_assistant.working']
  )
  state = 'retry'
  firstActivity = undefined
  secondActivity = 'Stale action'
  act(() => emitDataChange({ endpoint: '/pa/conversation' }))
  expect(await within(logElement).findAllByText(en['personal_assistant.retry_hint'])).toHaveLength(2)
  expect(screen.queryByRole('status', { name: en['personal_assistant.working'] })).not.toBeInTheDocument()
  expect(screen.queryByText('Stale action')).not.toBeInTheDocument()
})
