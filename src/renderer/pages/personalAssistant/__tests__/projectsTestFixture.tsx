import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider
} from '@tanstack/react-router'
import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, beforeEach, expect, vi } from 'vitest'

import { CodeStyleProvider } from '@renderer/components/CodeStyleProvider'
import { TabsProvider } from '@renderer/components/layout/TabsProvider'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import en from '@renderer/i18n/locales/en-us.json'
import { Route as globalRoute } from '@renderer/routes/app/personal-assistant'
import { Route as projectsRoute } from '@renderer/routes/app/projects'
import type { PlanCardData } from '@shared/data/api/schemas/paSchedules'
import type { PaSettings } from '@shared/data/api/schemas/paSettings'
import type { ProjectScope, WorkCardData } from '@shared/data/api/schemas/personalAssistant'
import type { DataRequest, DataResponse } from '@shared/data/api/types'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'

import { commandReply, commandRequest, dataReply, dataRequest, missingFixture } from './personalAssistantTransport'

vi.mock('virtua', () => import('./conversationVirtualizer'))

export const i18n = createInstance()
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
  MockUsePreferenceUtils.setPreferenceValue('feature.personal_assistant.model_id', 'p::m')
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

export const paSettings: PaSettings = { mcps: [], skills: [], disabledTools: [], permissionMode: 'auto' }

export const alpha: ProjectScope = {
  workspaceId: 'alpha-12345678',
  name: 'Reports',
  schedulingEnabled: true,
  instructions: '',
  state: 'active',
  revision: 1,
  binding: 'unbound',
  managed: false
}
export const beta: ProjectScope = { ...alpha, workspaceId: 'beta-87654321', binding: 'bound' }
export const broken: ProjectScope = { ...alpha, workspaceId: 'broken', name: 'Broken reports', binding: 'needs_repair' }

export const alphaWork: WorkCardData = {
  workspaceId: alpha.workspaceId,
  workRef: 'alpha/work-ref',
  title: 'Same report',
  owner: 'Alpha only worker',
  revision: 4,
  artifacts: [],
  createdAt: 5,
  status: 'completed',
  continuation: {}
}
export const betaWork: WorkCardData = {
  ...alphaWork,
  workspaceId: beta.workspaceId,
  workRef: 'beta/work-ref',
  owner: 'Beta worker',
  continuation: { coordinatorWorkspaceId: beta.workspaceId }
}
export const betaPlan: PlanCardData = {
  id: 'beta-plan',
  workspaceId: beta.workspaceId,
  owner: 'project',
  revision: 1,
  execution: 'remind',
  timezone: 'UTC',
  trigger: { kind: 'once', at: 1893459600000 },
  sources: [],
  awareness: 'lookup',
  delivery: 'always',
  instruction: 'Beta only plan',
  nextRun: null,
  state: 'paused',
  actions: [],
  queuedCount: 0,
  runningCount: 0,
  missedCount: 1
}

export async function startProjects(url: string, customize?: (req: DataRequest) => Promise<DataResponse | undefined>) {
  const projects = [alpha, beta, broken]
  const bindings = {
    [alpha.workspaceId]: { agentId: 'agent-alpha', mainSessionId: 'fixed-alpha' },
    [beta.workspaceId]: { agentId: 'agent-beta', mainSessionId: 'fixed-beta' },
    global: { agentId: 'agent-global', mainSessionId: 'fixed-global' }
  }
  const work = [alphaWork, betaWork]
  const plans = [betaPlan]
  const reads = ['/providers', '/agent-workspaces']
  const requests: DataRequest[] = []
  dataRequest.mockImplementation(async (req) => {
    requests.push(req)
    const customized = await customize?.(req)
    if (customized) return customized
    const { id, method, path, params, body } = req
    if (method === 'POST' && path === '/pa/scopes/ensure') {
      const destination = bindings[(body as { workspaceId?: string } | undefined)?.workspaceId ?? 'global']
      return destination ? dataReply(id, destination) : missingFixture(req)
    }
    if (method === 'PUT' && path.startsWith('/pa/projects/')) {
      const index = projects.findIndex(({ workspaceId }) => path === `/pa/projects/${workspaceId}`)
      if (index < 0) return missingFixture(req)
      const { expectedRevision, ...patch } = body
      if (projects[index].revision !== expectedRevision) return missingFixture(req)
      projects[index] = { ...projects[index], ...patch, revision: expectedRevision + 1 }
      return dataReply(id, projects[index])
    }
    if (method !== 'GET') return missingFixture(req)
    if (path === '/pa/settings') return dataReply(id, paSettings)
    if (path === '/pa/scopes') return dataReply(id, [...projects])
    if (path === '/pa/conversation') {
      const scope = params?.coordinatorWorkspaceId
      const name = scope === alpha.workspaceId ? 'Alpha' : scope === beta.workspaceId ? 'Beta' : 'Global'
      return dataReply(id, {
        schedulingEnabled: true,
        entries: [{ id: name, kind: 'answer', text: `${name} fixed history`, attachments: [], createdAt: 1 }],
        work: work.filter((item) => scope === undefined || item.workspaceId === scope)
      })
    }
    if (path === '/pa/works')
      return dataReply(
        id,
        work.filter((item) => item.workspaceId === params?.workspaceId)
      )
    if (path.startsWith('/pa/works/')) {
      const ref = decodeURIComponent(path.slice('/pa/works/'.length))
      if (ref.endsWith('/process')) return dataReply(id, { delivered: false, runs: [] })
      if (ref.endsWith('/model')) return dataReply(id, { source: 'worker', model: null })
      const record = work.find((item) => item.workRef === ref && item.workspaceId === params?.workspaceId)
      return record ? dataReply(id, record) : missingFixture(req)
    }
    if (path === '/pa/schedules')
      return dataReply(
        id,
        plans.filter((item) => item.workspaceId === params?.workspaceId)
      )
    if (reads.includes(path)) return dataReply(id, [])
    if (path.startsWith('/agents/'))
      return dataReply(id, {
        id: path.split('/').at(-1),
        type: 'pi-durable',
        name: 'Coordinator',
        model: 'p::m',
        configuration: {}
      })
    if (path === '/providers/p') return dataReply(id, { id: 'p', name: 'Test provider' })
    if (path === '/models/p::m')
      return dataReply(id, {
        id: 'p::m',
        modelId: 'm',
        name: 'Test model',
        providerId: 'p',
        isEnabled: true,
        capabilities: []
      })
    return missingFixture(req)
  })
  commandRequest.mockImplementation(async (route) => {
    if (route === 'skill.reconcile' || route === 'ai.agent.session.commands') return commandReply(undefined)
    if (route === 'ai.personal_assistant.approvals.list') return commandReply([])
    if (route === 'ai.personal_assistant.submit') return commandReply({ mode: 'accepted' })
    throw new Error('Unexpected command ' + route)
  })
  const root = createRootRoute()
  const app = createRoute({ getParentRoute: () => root, path: '/app', component: Outlet })
  const project = createRoute({
    getParentRoute: () => app,
    path: 'projects',
    component: projectsRoute.options.component,
    validateSearch: projectsRoute.options.validateSearch
  })
  const global = createRoute({
    getParentRoute: () => app,
    path: 'personal-assistant',
    component: globalRoute.options.component,
    validateSearch: globalRoute.options.validateSearch
  })
  const router = createRouter({
    routeTree: root.addChildren([app.addChildren([project, global])]),
    history: createMemoryHistory({ initialEntries: [url] })
  })
  await router.load()
  const { Wrapper } = createSWRTestWrapper()
  const view = render(
    <I18nextProvider i18n={i18n}>
      <Wrapper>
        <CodeStyleProvider>
          <TabsProvider includePinnedTabs={false}>
            <RouterProvider router={router} />
          </TabsProvider>
        </CodeStyleProvider>
      </Wrapper>
    </I18nextProvider>
  )
  const user = userEvent.setup()
  return {
    projects,
    work,
    router,
    view,
    user,
    requests,
    ensures: () => requests.filter((req) => req.method === 'POST' && req.path === '/pa/scopes/ensure'),
    sends: () =>
      commandRequest.mock.calls.filter(([route]) => route === 'ai.personal_assistant.submit').map(([, input]) => input),
    type: async (text: string) => {
      const textbox = await screen.findByRole('textbox', { name: en['personal_assistant.input.placeholder'] })
      if (textbox instanceof HTMLTextAreaElement) await user.click(textbox)
      await act(() => vi.dynamicImportSettled())
      await waitFor(() =>
        expect(screen.getByRole('textbox', { name: en['personal_assistant.input.placeholder'] })).toHaveAttribute(
          'contenteditable',
          'true'
        )
      )
      act(() => screen.getByRole('textbox', { name: en['personal_assistant.input.placeholder'] }).focus())
      await user.paste(text)
    }
  }
}
