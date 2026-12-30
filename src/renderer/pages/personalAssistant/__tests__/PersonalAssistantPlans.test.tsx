import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, expect, it, vi } from 'vitest'

import { CodeStyleProvider } from '@renderer/components/CodeStyleProvider'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import en from '@renderer/i18n/locales/en-us.json'
import type { PlanCardData } from '@shared/data/api/schemas/paSchedules'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'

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

afterEach(() => {
  cleanup()
  dataRequest.mockReset()
  commandRequest.mockReset()
})

async function setup(schedulingEnabled?: true) {
  MockUsePreferenceUtils.resetMocks()
  for (const key of [
    'agent.input.toolbar.pinned_tools',
    'feature.personal_assistant.reasoning_effort',
    'chat.message.font_size',
    'chat.input.send_message_shortcut'
  ] as const) {
    MockUsePreferenceUtils.setPreferenceValue(key, getDefaultValue(key))
  }
  window.scrollTo = vi.fn()
  HTMLElement.prototype.hasPointerCapture ??= () => false
  HTMLElement.prototype.setPointerCapture ??= () => {}
  HTMLElement.prototype.releasePointerCapture ??= () => {}
  HTMLElement.prototype.scrollIntoView ??= () => {}

  const plan: PlanCardData = {
    id: 'check-plan',
    workspaceId: 'reports-workspace',
    revision: 1,
    owner: 'project',
    execution: 'remind',
    timezone: 'UTC',
    awareness: 'lookup',
    delivery: 'always',
    instruction: 'Review the Friday report',
    sources: [],
    trigger: { kind: 'once', at: Date.parse('2027-01-22T09:00:00.000Z') },
    nextRun: '2027-01-22T09:00:00.000Z',
    state: 'active',
    queuedCount: 0,
    runningCount: 0,
    missedCount: 0,
    actions: ['edit']
  }
  const reads: Record<string, unknown> = {
    '/agents/pa': { id: 'pa', type: 'pi-durable', name: 'Personal Assistant', model: null, configuration: {} },
    '/pa/settings': { mcps: [], knowledgeBaseIds: [], skills: [], disabledTools: [], permissionMode: 'auto' },
    '/providers': [],
    '/pa/conversation': {
      schedulingEnabled,
      entries: [{ id: 'previous-input', kind: 'input', text: 'Global conversation', attachments: [], createdAt: 1 }],
      work: []
    },
    '/pa/schedules': [plan]
  }
  dataRequest.mockImplementation(async (req) => {
    if (req.method === 'POST' && req.path === '/pa/scopes/ensure' && req.body === undefined)
      return dataReply(req.id, { agentId: 'pa', mainSessionId: 'pa-conversation' })
    return req.method === 'GET' && req.path in reads ? dataReply(req.id, reads[req.path]) : missingFixture(req)
  })
  commandRequest.mockImplementation(async (route) => {
    if (route === 'ai.personal_assistant.approvals.list') return commandReply([])
    if (route === 'ai.agent.session.commands' || route === 'skill.reconcile') return commandReply(undefined)
    throw new Error('Unexpected command ' + route)
  })

  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
  const root = createRootRoute()
  const pa = createRoute({
    getParentRoute: () => root,
    path: '/app/personal-assistant',
    component: PersonalAssistantPage,
    validateSearch: (search: Record<string, unknown>) => ({ workRef: search.workRef as string | undefined })
  })
  const router = createRouter({
    routeTree: root.addChildren([pa]),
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
  expect(await screen.findByText('Global conversation')).toBeVisible()
  return { user, reads }
}

it('hides plans and stops requesting updates when the profile loses scheduling access', async () => {
  const { user, reads } = await setup(true)
  await user.click(screen.getByRole('button', { name: en['navbar.show_sidebar'] }))
  await user.click(await screen.findByRole('button', { name: en['personal_assistant.plan.list'] }))
  const panel = await screen.findByRole('complementary', { name: en['personal_assistant.plan.list'] })
  expect(await within(panel).findByText('Review the Friday report')).toBeVisible()
  reads['/pa/conversation'] = { entries: [], work: [] }
  act(() => emitDataChange({ endpoint: '/pa/conversation' }))
  await waitFor(() => expect(screen.queryByText('Review the Friday report')).not.toBeInTheDocument())
  expect(screen.queryByRole('button', { name: en['personal_assistant.plan.list'] })).not.toBeInTheDocument()
  const count = dataCalls('GET').filter((req) => req.path === '/pa/schedules').length
  act(() => emitDataChange({ endpoint: '/pa/schedules', kind: 'projection' }))
  expect(dataCalls('GET').filter((req) => req.path === '/pa/schedules')).toHaveLength(count)
})

it('does not expose scheduling or request its data in an ordinary profile', async () => {
  const { user } = await setup()
  await user.click(screen.getByRole('button', { name: en['navbar.show_sidebar'] }))
  expect(screen.queryByRole('button', { name: en['personal_assistant.plan.list'] })).not.toBeInTheDocument()
  act(() => emitDataChange({ endpoint: '/pa/schedules', kind: 'projection' }))
  expect(dataCalls('GET').filter((req) => req.path === '/pa/schedules')).toEqual([])
})

it('loads plans lazily when switching to the Plans tab in the right sidebar without opening a project assistant', async () => {
  const { user } = await setup(true)
  expect(screen.queryByRole('combobox', { name: 'Project scope' })).not.toBeInTheDocument()
  expect(dataCalls('GET').filter((req) => req.path === '/pa/schedules')).toEqual([])
  await user.click(screen.getByRole('button', { name: en['navbar.show_sidebar'] }))
  expect(dataCalls('GET').filter((req) => req.path === '/pa/schedules')).toEqual([])
  await user.click(await screen.findByRole('button', { name: en['personal_assistant.plan.list'] }))
  const panel = await screen.findByRole('complementary', { name: en['personal_assistant.plan.list'] })
  expect(await within(panel).findByText('Review the Friday report')).toBeVisible()
  expect(dataCalls('GET').filter((req) => req.path === '/pa/schedules')).toHaveLength(1)
  expect(dataCalls('POST')).toEqual([expect.objectContaining({ path: '/pa/scopes/ensure', body: undefined })])
  expect(commandRequest).not.toHaveBeenCalledWith('ai.pa.schedule.change', expect.anything())
})
