import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import { CodeStyleProvider } from '@renderer/components/CodeStyleProvider'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import en from '@renderer/i18n/locales/en-us.json'
import type { ProjectScope, WorkCardData } from '@shared/data/api/schemas/personalAssistant'
import { aiRequestSchemas } from '@shared/ipc/schemas/ai'

import PersonalAssistantPage from '../PersonalAssistantPage'
import {
  commandReply,
  commandRequest,
  dataCalls,
  dataReply,
  dataRequest,
  emitDataChange,
  missingFixture
} from './personalAssistantTransport'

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
  MockUsePreferenceUtils.setPreferenceValue('feature.personal_assistant.model_id', 'p::chat')
  MockUsePreferenceUtils.setPreferenceValue('chat.message.font_size', 14)
  MockUsePreferenceUtils.setPreferenceValue('chat.input.send_message_shortcut', ['Enter'])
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

const north: ProjectScope = {
  workspaceId: 'north-12345678',
  name: 'Reports',
  instructions: '',
  state: 'active',
  revision: 1,
  binding: 'unbound',
  managed: false
}
const south: ProjectScope = { ...north, workspaceId: 'south-87654321', binding: 'bound' }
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
    '/pa/scopes': [north, south],
    '/pa/conversation': {
      entries: [
        { id: 'old-message', kind: 'input', text: 'Original global conversation', attachments: [], createdAt: 300 }
      ],
      work
    },
    '/agent-workspaces': [{ id: ordinaryWorkspace, name: 'Ordinary workspace' }],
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
    select: async (name: string) => {
      await user.click(screen.getByRole('combobox', { name: 'Project scope' }))
      await user.click(await screen.findByRole('option', { name }))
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

it('keeps the global conversation and submits the selected same-name workspace only after sending', async () => {
  const pa = await openPage()
  const openSettings = screen.getByRole('button', { name: 'Project settings' })
  await pa.user.click(openSettings)
  const settings = await screen.findByRole('dialog', { name: 'Project settings' })
  expect(await within(settings).findByRole('button', { name: /Reports · #87654321/ })).toBeVisible()
  await pa.user.click(within(settings).getByRole('button', { name: 'Close' }))
  await waitFor(() => expect(openSettings).toHaveFocus())

  await pa.select('Reports · #87654321')
  expect(within(screen.getByRole('log')).getByText('Original global conversation')).toBeVisible()
  expect(pa.sends()).toEqual([])
  expect(dataCalls('POST')).toEqual([expect.objectContaining({ path: '/pa/scopes/ensure' })])

  await pa.type('Summarize')
  await pa.send()
  expect(pa.sends()).toEqual([
    { workspaceId: south.workspaceId, userMessageParts: [{ type: 'text', text: 'Summarize' }] }
  ])
  await pa.select('No project selected')
  await pa.type('Summarize')
  await pa.send()
  expect(pa.sends().at(-1)).toEqual({ userMessageParts: [{ type: 'text', text: 'Summarize' }] })
})

it('does not restore project text in an unscoped composer when workspace files are unavailable', async () => {
  const scoped = await openPage()
  await scoped.select('Reports · #12345678')
  await scoped.type('Project-only notes')
  expect(screen.getByRole('textbox')).toHaveTextContent('Project-only notes')
  cleanup()

  const unscoped = await openPage()
  await unscoped.type('New request')
  await unscoped.send()
  expect(unscoped.sends()).toEqual([{ userMessageParts: [{ type: 'text', text: 'New request' }] }])
})

it('keeps the draft and scope after a main-process rejection and an archive notification', async () => {
  const pa = await openPage()
  await pa.select('Reports · #12345678')
  await pa.type('Keep this draft')
  pa.reply(() => {
    pa.reads['/pa/scopes'] = [{ ...north, state: 'archived', revision: 2 }, south]
    return commandReply({ mode: 'blocked', reason: 'paused' })
  })
  await pa.send()
  expect(pa.sends()).toEqual([
    { workspaceId: north.workspaceId, userMessageParts: [{ type: 'text', text: 'Keep this draft' }] }
  ])
  expect(await screen.findByRole('alert')).toHaveTextContent('unavailable for new work')
  act(() => emitDataChange({ endpoint: '/pa/scopes', kind: 'projection' }))
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Project scope' })).toHaveTextContent('Archived'))
  expect(screen.getByRole('textbox')).toHaveTextContent('Keep this draft')
  expect(screen.getByRole('button', { name: en['chat.input.send'] })).toHaveAttribute('aria-disabled', 'true')
  await pa.send()
  expect(pa.sends()).toHaveLength(1)

  pa.reads['/pa/scopes'] = [{ ...north, revision: 3 }, south]
  act(() => emitDataChange({ endpoint: '/pa/scopes', kind: 'projection' }))
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Project scope' })).not.toHaveTextContent('Archived'))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('textbox')).toHaveTextContent('Keep this draft')

  await pa.select('Reports · #87654321')
  pa.reply(() => commandReply({ mode: 'accepted' }))
  await pa.send()
  expect(pa.sends().at(-1)).toEqual({
    workspaceId: south.workspaceId,
    userMessageParts: [{ type: 'text', text: 'Keep this draft' }]
  })
})

it('does not apply a late scope rejection to another selected project', async () => {
  const pa = await openPage()
  const response = Promise.withResolvers<ReturnType<typeof commandReply>>()
  await pa.select('Reports · #12345678')
  await pa.type('Review my draft')
  pa.reply(() => response.promise)
  await pa.send()
  await waitFor(() => expect(pa.sends()).toHaveLength(1))
  await pa.select('Reports · #87654321')
  await act(async () => {
    response.resolve(commandReply({ mode: 'blocked', reason: 'paused' }))
    await response.promise
  })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('textbox')).toHaveTextContent('Review my draft')
  expect(screen.getByRole('combobox', { name: 'Project scope' })).toHaveTextContent('#87654321')
})

it('keeps a lost submission receipt visible after a project rename', async () => {
  const pa = await openPage()
  await pa.select('Reports · #12345678')
  await pa.type('Confirm receipt before sending again')
  pa.reply(() => {
    throw new Error('IPC disconnected')
  })
  await pa.send()
  expect(await screen.findByRole('alert')).toHaveTextContent(en['personal_assistant.send_unknown'])

  pa.reads['/pa/scopes'] = [{ ...north, name: 'New name', revision: 2 }, south]
  act(() => emitDataChange({ endpoint: '/pa/scopes', kind: 'projection' }))
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Project scope' })).toHaveTextContent('New name'))
  expect(screen.getByRole('alert')).toHaveTextContent(en['personal_assistant.send_unknown'])
  expect(screen.getByRole('textbox')).toHaveTextContent('Confirm receipt before sending again')
  expect(pa.sends()).toHaveLength(1)
})

it('continues only the exact work reference after clearing or matching the explicit scope', async () => {
  const first = fixtureWork('work-north', north.workspaceId)
  const second = fixtureWork('work-south', south.workspaceId)
  const ordinary = fixtureWork('work-ordinary', ordinaryWorkspace)
  const pa = await openPage({ work: [first, second, ordinary] })
  pa.reads['/pa/works/work-south/model'] = { source: 'worker', model: null }
  pa.reads['/pa/works/work-south/process'] = { delivered: false, runs: [] }
  await pa.select('Reports · #12345678')
  await pa.type('Revise')
  const southCard = screen.getByRole('article', { name: 'Weekly report · Reports · #87654321' })
  expect(within(southCard).getByText('Reports · #87654321')).toBeVisible()
  expect(within(southCard).queryByText('#rk-south')).not.toBeInTheDocument()
  expect(within(southCard).queryByText('Version 2')).not.toBeInTheDocument()
  await pa.user.click(within(southCard).getByRole('button', { name: /^Weekly report/ }))
  const details = await screen.findByRole('complementary', { name: 'Weekly report' })
  await waitFor(() => expect(details).toBeVisible())
  expect(within(details).getByText('Reports · #87654321')).toBeVisible()
  expect(within(details).getByText('#work-south')).toBeVisible()
  expect(within(details).getByText('Version 2')).toBeVisible()
  await pa.user.click(within(details).getByRole('button', { name: 'Continue Editing' }))
  await pa.send()
  expect(pa.sends()).toEqual([])
  expect(await screen.findByRole('alert')).toHaveTextContent('outside the selected project')
  await pa.select('Reports · #87654321')
  await pa.send()
  expect(pa.sends()).toEqual([
    {
      workspaceId: south.workspaceId,
      workRef: second.workRef,
      expectedRevision: second.revision,
      userMessageParts: [{ type: 'text', text: 'Revise' }]
    }
  ])

  await pa.select('No project selected')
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
