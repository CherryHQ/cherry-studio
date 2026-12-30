import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import { CodeStyleProvider } from '@renderer/components/CodeStyleProvider'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import en from '@renderer/i18n/locales/en-us.json'
import type { WorkCardData } from '@shared/data/api/schemas/personalAssistant'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'
import { aiRequestSchemas } from '@shared/ipc/schemas/ai'

import PersonalAssistantPage from '../PersonalAssistantPage'
import { commandReply, commandRequest, dataReply, dataRequest, missingFixture } from './personalAssistantTransport'

vi.mock('virtua', () => import('./conversationVirtualizer'))
vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useDataApi')
vi.mock('@data/DataApiService', async (importActual) => {
  const { installPersonalAssistantTransport } = await import('./personalAssistantTransport')
  installPersonalAssistantTransport()
  return importActual()
})

const i18n = createInstance()
beforeAll(async () => {
  window.scrollTo = vi.fn()
  HTMLElement.prototype.hasPointerCapture ??= () => false
  HTMLElement.prototype.setPointerCapture ??= () => {}
  HTMLElement.prototype.releasePointerCapture ??= () => {}
  HTMLElement.prototype.scrollIntoView ??= () => {}
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
})

const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
const rangeBounds = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect')

beforeEach(() => {
  MockCacheUtils.resetMocks()
  MockUsePreferenceUtils.resetMocks()
  for (const key of [
    'agent.input.toolbar.pinned_tools',
    'feature.personal_assistant.reasoning_effort',
    'chat.message.font_size',
    'chat.input.send_message_shortcut'
  ] as const) {
    MockUsePreferenceUtils.setPreferenceValue(key, getDefaultValue(key))
  }
  MockUsePreferenceUtils.setPreferenceValue('feature.personal_assistant.model_id', 'p::chat')
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => new DOMRect() }
  })
})

afterEach(() => {
  cleanup()
  dataRequest.mockReset()
  commandRequest.mockReset()
  for (const [key, descriptor] of [
    ['getClientRects', rangeRects],
    ['getBoundingClientRect', rangeBounds]
  ] as const) {
    if (descriptor) Object.defineProperty(Range.prototype, key, descriptor)
    else Reflect.deleteProperty(Range.prototype, key)
  }
})

const northWorkspaceId = 'north-12345678'
const southWorkspaceId = 'south-87654321'
const ordinaryWorkspace = 'ordinary-22334455'
const fixtureWork = (workRef: string, workspaceId: string): WorkCardData => ({
  workRef,
  workspaceId,
  revision: 2,
  title: 'Weekly report',
  owner: 'Cherry Assistant',
  status: 'completed',
  artifacts: [],
  createdAt: 500
})

async function openPage({ work = [] }: { work?: WorkCardData[] } = {}) {
  const reads: Record<string, unknown> = {
    '/pa/settings': { mcps: [], knowledgeBaseIds: [], skills: [], disabledTools: [], permissionMode: 'auto' },
    '/pa/conversation': {
      entries: [
        { id: 'old-message', kind: 'input', text: 'Original global conversation', attachments: [], createdAt: 300 }
      ],
      work
    },
    '/agent-workspaces': [
      { id: northWorkspaceId, name: 'Reports' },
      { id: southWorkspaceId, name: 'Reports' },
      { id: ordinaryWorkspace, name: 'Ordinary workspace' }
    ],
    '/providers/p': { id: 'p', name: 'Test provider' },
    '/agents/pa': { id: 'pa', type: 'pi-durable', name: 'Personal Assistant', model: 'p::chat', configuration: {} },
    '/models/p::chat': {
      id: 'p::chat',
      modelId: 'chat',
      name: 'Agent model',
      providerId: 'p',
      isEnabled: true,
      capabilities: []
    },
    '/providers': []
  }
  dataRequest.mockImplementation(async (req) => {
    if (req.method === 'POST' && req.path === '/pa/scopes/ensure' && req.body === undefined)
      return dataReply(req.id, { agentId: 'pa', mainSessionId: 'root' })
    if (req.method === 'GET' && req.path in reads) return dataReply(req.id, reads[req.path])
    return missingFixture(req)
  })
  type SubmitReply = ReturnType<typeof commandReply>
  let replyToSubmit: () => SubmitReply | Promise<SubmitReply> = () => commandReply({ mode: 'accepted' })
  commandRequest.mockImplementation(async (route, input) => {
    if (route === 'ai.personal_assistant.approvals.list') return commandReply([])
    if (route === 'ai.agent.session.commands' || route === 'skill.reconcile') return commandReply(undefined)
    if (route === 'ai.personal_assistant.submit') {
      aiRequestSchemas[route].input.parse(input)
      return replyToSubmit()
    }
    throw new Error('Unexpected command ' + route)
  })

  const root = createRootRoute()
  const paRoute = createRoute({
    getParentRoute: () => root,
    path: '/app/personal-assistant',
    component: PersonalAssistantPage,
    validateSearch: (search: Record<string, unknown>) => ({ workRef: search.workRef as string | undefined })
  })
  const router = createRouter({
    routeTree: root.addChildren([paRoute]),
    history: createMemoryHistory({ initialEntries: ['/app/personal-assistant'] })
  })
  await router.load()
  const { Wrapper } = createSWRTestWrapper()
  render(
    <I18nextProvider i18n={i18n}>
      <Wrapper>
        <CodeStyleProvider>
          <RouterProvider router={router} />
        </CodeStyleProvider>
      </Wrapper>
    </I18nextProvider>
  )
  const user = userEvent.setup()
  const field = await screen.findByRole('textbox', { name: en['personal_assistant.input.placeholder'] })
  if (field instanceof HTMLTextAreaElement) await user.click(field)
  await act(() => vi.dynamicImportSettled())
  await waitFor(() => expect(screen.getByRole('textbox')).toHaveAttribute('contenteditable', 'true'))
  return {
    user,
    reads,
    reply: (next: typeof replyToSubmit) => {
      replyToSubmit = next
    },
    type: async (text: string) => {
      act(() => screen.getByRole('textbox').focus())
      await user.paste(text)
    },
    send: () => user.click(screen.getByRole('button', { name: en['chat.input.send'] })),
    sends: () =>
      commandRequest.mock.calls.filter(([route]) => route === 'ai.personal_assistant.submit').map(([, body]) => body)
  }
}

it('keeps a lost submission receipt visible and retains the draft without project scope UI', async () => {
  const pa = await openPage()
  expect(screen.queryByRole('combobox', { name: 'Project scope' })).not.toBeInTheDocument()
  await pa.type('Confirm receipt before sending again')
  pa.reply(() => {
    throw new Error('IPC disconnected')
  })
  await pa.send()
  expect(await screen.findByRole('alert')).toHaveTextContent(en['personal_assistant.send_unknown'])
  expect(screen.getByRole('textbox')).toHaveTextContent('Confirm receipt before sending again')
  expect(pa.sends()).toHaveLength(1)
})

it('disambiguates workspace labels on work cards and details and continues any work reference directly', async () => {
  const first = fixtureWork('work-north', northWorkspaceId)
  const second = fixtureWork('work-south', southWorkspaceId)
  const ordinary = fixtureWork('work-ordinary', ordinaryWorkspace)
  const pa = await openPage({ work: [first, second, ordinary] })
  pa.reads['/pa/works/work-south/model'] = { source: 'worker', model: null }
  pa.reads['/pa/works/work-south/process'] = { delivered: false, runs: [] }
  await pa.type('Revise')
  const southCard = screen.getByRole('article', { name: 'Weekly report · Reports · #87654321' })
  expect(within(southCard).getByText('Reports · #87654321')).toBeVisible()
  expect(within(southCard).queryByText('Version 2')).not.toBeInTheDocument()
  await pa.user.click(within(southCard).getByRole('button', { name: /^Weekly report/ }))
  const details = await screen.findByRole('complementary', { name: 'Weekly report' })
  await waitFor(() => expect(details).toBeVisible())
  expect(within(details).getByText('Reports · #87654321')).toBeVisible()
  expect(within(details).queryByText('#work-south')).not.toBeInTheDocument()
  expect(within(details).getByText('Version 2')).toBeVisible()
  await pa.user.click(within(details).getByRole('button', { name: 'Continue Editing' }))
  await pa.send()
  expect(pa.sends()).toEqual([
    {
      workRef: second.workRef,
      expectedRevision: second.revision,
      userMessageParts: [{ type: 'text', text: 'Revise' }]
    }
  ])

  const ordinaryCard = screen.getByRole('article', { name: 'Weekly report · Ordinary workspace' })
  expect(within(ordinaryCard).getByText('Ordinary workspace')).toBeVisible()
  await pa.user.click(within(ordinaryCard).getByRole('button', { name: 'Continue Editing' }))
  await pa.type('Continue ordinary work')
  await pa.send()
  expect(pa.sends().at(-1)).toEqual({
    workRef: ordinary.workRef,
    expectedRevision: ordinary.revision,
    userMessageParts: [{ type: 'text', text: 'Continue ordinary work' }]
  })
})

it('keeps the editor active, preserves selection and IME composition, and sends only the chosen worker answer across updates', async () => {
  let notify!: () => void
  using events = vi.spyOn(window.api.ipcApi, 'on')
  events.mockImplementation((name, callback) => {
    if (name === 'ai.personal_assistant.approvals.changed') notify = () => callback(undefined)
    return () => {}
  })
  const pa = await openPage()
  await pa.type('Independent message')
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
  await pa.user.keyboard('{Enter}')
  await waitFor(() =>
    expect(pa.sends()).toEqual([{ userMessageParts: [{ type: 'text', text: 'Independent message' }] }])
  )

  await pa.user.type(report.getByRole('textbox'), 'Spreadsheet')
  await pa.user.click(report.getByRole('button', { expanded: true }))
  await pa.type('Continue writing')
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
  await pa.user.type(answer, 'Landscape')
  await pa.user.click(screen.getByRole('button', { name: /PDF/ }))
  expect(commandRequest).toHaveBeenCalledWith('ai.personal_assistant.approvals.respond', {
    approvalId: 'Appendix',
    approved: true,
    updatedInput: expect.objectContaining({
      answers: { 'Format?': 'PDF' },
      annotations: { 'Format?': { notes: 'Landscape' } }
    })
  })
  await waitFor(() => expect(screen.queryByText('Appendix')).not.toBeInTheDocument())
  await pa.user.click(report.getByRole('button', { expanded: false }))
  expect(report.getByRole('textbox')).toHaveValue('Spreadsheet')
  expect(pa.sends()).toHaveLength(1)
})
