import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import { CodeStyleProvider } from '@renderer/components/CodeStyleProvider'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import en from '@renderer/i18n/locales/en-us.json'
import type { PaSettings, UpdatePaSettings } from '@shared/data/api/schemas/paSettings'
import type { ProjectScope } from '@shared/data/api/schemas/personalAssistant'
import type { InstalledSkill } from '@shared/data/api/schemas/skills'
import type { DataRequest, DataResponse } from '@shared/data/api/types'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'

import PersonalAssistantPage from '../PersonalAssistantPage'
import { usePaComposerSettings } from '../usePaComposerSettings'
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

const alpha: ProjectScope = {
  workspaceId: 'alpha-11111111',
  name: 'Alpha',
  instructions: '',
  state: 'active',
  revision: 1,
  binding: 'unbound',
  managed: false
}

const skill: InstalledSkill = {
  id: 'report-skill',
  name: 'Report template',
  description: null,
  folderName: 'report-template',
  source: 'local',
  sourceUrl: null,
  namespace: null,
  author: null,
  version: null,
  sourceTags: [],
  contentHash: 'content',
  isGlobalEnabled: true,
  isEnabled: true,
  mirrorEnabled: false,
  createdAt: '',
  updatedAt: ''
}

async function startPersonalAssistant(
  extraHandler: (req: DataRequest) => DataResponse | Promise<DataResponse | undefined> | undefined
) {
  const requests: DataRequest[] = []
  dataRequest.mockImplementation(async (req) => {
    requests.push(req)
    const custom = await extraHandler(req)
    if (custom) return custom
    if (req.method === 'POST' && req.path === '/pa/scopes/ensure')
      return dataReply(req.id, { agentId: 'pa-global', mainSessionId: 'global-main' })
    if (req.method === 'GET' && req.path === '/pa/scopes') return dataReply(req.id, [alpha])
    if (req.method === 'GET' && req.path === '/pa/conversation')
      return dataReply(req.id, {
        entries: [{ id: 'g1', kind: 'answer', text: 'Global fixed history', attachments: [], createdAt: 1 }],
        work: []
      })
    if (req.method === 'GET' && req.path === '/agents/pa-global')
      return dataReply(req.id, {
        id: 'pa-global',
        type: 'pi-durable',
        name: 'Personal Assistant',
        model: 'p::chat',
        configuration: {}
      })
    if (req.method === 'GET' && req.path === '/providers/p')
      return dataReply(req.id, { id: 'p', name: 'Test provider' })
    if (req.method === 'GET' && req.path === '/models/p::chat')
      return dataReply(req.id, {
        id: 'p::chat',
        modelId: 'chat',
        name: 'Agent model',
        providerId: 'p',
        isEnabled: true,
        capabilities: []
      })
    if (req.method === 'GET' && req.path === '/providers') return dataReply(req.id, [])
    return missingFixture(req)
  })
  commandRequest.mockImplementation(async (route) => {
    if (route === 'ai.personal_assistant.approvals.list') return commandReply([])
    if (route === 'skill.reconcile' || route === 'ai.agent.session.commands') return commandReply(undefined)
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
  await screen.findByText('Global fixed history')
  return {
    user: userEvent.setup(),
    requests,
    sends: () =>
      commandRequest.mock.calls.filter(([route]) => route === 'ai.personal_assistant.submit').map(([, body]) => body)
  }
}

it('saves individual composer changes to shared settings and adopts the returned bindings', async () => {
  let shared: PaSettings = {
    mcps: ['mcp-report'],
    knowledgeBaseIds: [],
    disabledTools: [],
    permissionMode: 'auto',
    skills: [skill]
  }
  dataRequest.mockImplementation(async (req) => {
    if (req.path !== '/pa/settings') return missingFixture(req)
    if (req.method === 'PATCH')
      shared = { ...shared, ...(req.body as Pick<UpdatePaSettings, 'mcps' | 'permissionMode'>) }
    return dataReply(req.id, shared)
  })
  const { result } = renderHook(() => usePaComposerSettings(), { wrapper: createSWRTestWrapper().Wrapper })
  expect(result.current.settings.disabled).toBe(true)
  expect(result.current.skillsPending).toBe(true)
  await waitFor(() => expect(result.current.settings.disabled).toBe(false))
  expect(result.current.skillsPending).toBe(false)
  expect(result.current.skills).toEqual([skill])
  await act(async () => {
    await result.current.settings.onMcpServerIdsChange([])
  })
  expect(result.current.mcpServerIds).toEqual([])
  act(() => result.current.settings.onPermissionModeChange('default'))
  await waitFor(() => expect(result.current.settings.permissionMode).toBe('default'))
  expect(dataCalls('PATCH').map(({ path, body }) => ({ path, body }))).toEqual([
    { path: '/pa/settings', body: { mcps: [] } },
    { path: '/pa/settings', body: { permissionMode: 'default' } }
  ])
})

it('manages shared coordinator settings from Personal Assistant and syncs live updates', async () => {
  let shared: PaSettings = {
    mcps: ['mcp-report'],
    knowledgeBaseIds: [],
    disabledTools: [],
    permissionMode: 'auto',
    skills: [skill]
  }
  const page = await startPersonalAssistant(async (req) => {
    if (req.path === '/pa/settings' && req.method === 'GET') return dataReply(req.id, shared)
    if (req.path === '/pa/settings' && req.method === 'PATCH') {
      const { skillUpdates, ...settings } = req.body as UpdatePaSettings
      shared = {
        ...shared,
        ...settings,
        skills: shared.skills.map((item) => ({
          ...item,
          isEnabled: skillUpdates?.find(({ skillId }) => skillId === item.id)?.isEnabled ?? item.isEnabled
        }))
      }
      return dataReply(req.id, shared)
    }
    if (req.path === '/mcp-servers')
      return dataReply(req.id, {
        items: [
          { id: 'mcp-report', name: 'Report search', type: 'stdio', isActive: true },
          { id: 'other-window-server', name: 'Second search', type: 'stdio', isActive: true }
        ],
        total: 2
      })
    return undefined
  })

  const openSharedSettings = async () => {
    const showSidebar = screen.queryByRole('button', { name: en['navbar.show_sidebar'] })
    if (showSidebar) await page.user.click(showSidebar)
    await page.user.click(await screen.findByRole('button', { name: en['personal_assistant.shared_settings.title'] }))
    return screen.findByRole('dialog', { name: en['personal_assistant.shared_settings.title'] })
  }

  const dialog = await openSharedSettings()
  expect(within(dialog).getByText(en['personal_assistant.shared_settings.scope'])).toBeVisible()
  const server = await within(dialog).findByRole('switch', { name: 'Report search' })
  await waitFor(() => expect(server).toBeEnabled())
  expect(server).toBeChecked()
  await page.user.click(server)
  await page.user.click(within(dialog).getByRole('tab', { name: 'Skills' }))
  const report = await within(dialog).findByRole('switch', { name: 'Report template' })
  expect(report).toBeChecked()
  await page.user.click(report)
  await page.user.click(within(dialog).getByRole('tab', { name: 'Built-in tools' }))
  const readTool = within(dialog).getByRole('switch', { name: 'Read files' })
  expect(readTool).toBeChecked()
  await page.user.click(readTool)
  await page.user.click(
    within(dialog).getByRole('combobox', { name: en['library.config.agent.field.permission_mode.label'] })
  )
  expect(
    screen.queryByRole('option', { name: en['agent.settings.tooling.permissionMode.plan.title'] })
  ).not.toBeInTheDocument()
  await page.user.click(
    await screen.findByRole('option', { name: en['agent.settings.tooling.permissionMode.default.title'] })
  )
  shared = { ...shared, mcps: [...shared.mcps, 'other-window-server'] }
  act(() => emitDataChange({ endpoint: '/pa/settings' }))
  await page.user.click(within(dialog).getByRole('tab', { name: 'MCP servers' }))
  await waitFor(() => expect(within(dialog).getByRole('switch', { name: 'Second search' })).toBeChecked())
  expect(within(dialog).getByRole('switch', { name: 'Report search' })).not.toBeChecked()
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Save' })).toBeEnabled())
  await page.user.click(within(dialog).getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled())
  expect(page.requests.filter(({ method }) => method === 'PATCH')).toEqual([
    expect.objectContaining({
      path: '/pa/settings',
      body: {
        mcps: ['other-window-server'],
        disabledTools: ['read'],
        permissionMode: 'default',
        skillUpdates: [{ skillId: skill.id, isEnabled: false }]
      }
    })
  ])
  await page.user.click(within(dialog).getByRole('button', { name: 'Close' }))

  const reopened = await openSharedSettings()
  expect(await within(reopened).findByRole('switch', { name: 'Report search' })).not.toBeChecked()
  expect(
    within(reopened).getByRole('combobox', { name: en['library.config.agent.field.permission_mode.label'] })
  ).toHaveTextContent(en['agent.settings.tooling.permissionMode.default.title'])
  await page.user.click(within(reopened).getByRole('tab', { name: 'Skills' }))
  expect(await within(reopened).findByRole('switch', { name: 'Report template' })).not.toBeChecked()
  await page.user.click(within(reopened).getByRole('tab', { name: 'Built-in tools' }))
  expect(await within(reopened).findByRole('switch', { name: 'Read files' })).not.toBeChecked()
  shared = { ...shared, permissionMode: 'auto', mcps: [...shared.mcps, 'mcp-report'] }
  act(() => emitDataChange({ endpoint: '/pa/settings' }))
  await waitFor(() =>
    expect(
      within(reopened).getByRole('combobox', { name: en['library.config.agent.field.permission_mode.label'] })
    ).toHaveTextContent(en['agent.settings.tooling.permissionMode.auto.title'])
  )
  await page.user.click(within(reopened).getByRole('tab', { name: 'MCP servers' }))
  expect(await within(reopened).findByRole('switch', { name: 'Report search' })).toBeChecked()
  expect(page.sends()).toEqual([])
})

it('manages projects directly inside Shared Assistant Settings', async () => {
  const shared: PaSettings = {
    mcps: [],
    knowledgeBaseIds: [],
    disabledTools: [],
    permissionMode: 'default',
    skills: []
  }
  let scopes: ProjectScope[] = [alpha]
  const workspaces = [
    { id: alpha.workspaceId, name: alpha.name, path: '/tmp/alpha', type: 'user' as const },
    { id: 'beta-22222222', name: 'Beta', path: '/tmp/beta', type: 'user' as const }
  ]
  const page = await startPersonalAssistant(async (req) => {
    if (req.path === '/pa/settings' && req.method === 'GET') return dataReply(req.id, shared)
    if (req.path === '/pa/scopes' && req.method === 'GET') return dataReply(req.id, scopes)
    if (req.path === '/agent-workspaces' && req.method === 'GET') return dataReply(req.id, workspaces)
    if (req.path === '/pa/projects' && req.method === 'POST') {
      const { workspaceId } = req.body as { workspaceId: string }
      const ws = workspaces.find((item) => item.id === workspaceId)!
      const created: ProjectScope = {
        workspaceId: ws.id,
        name: ws.name,
        instructions: '',
        state: 'active',
        revision: 1,
        binding: 'unbound',
        managed: false
      }
      scopes = [...scopes, created]
      return dataReply(req.id, created)
    }
    if (req.path === '/pa/projects/beta-22222222' && req.method === 'PUT') {
      const body = req.body as { instructions?: string; policyOverride?: ProjectScope['policyOverride'] }
      const updated: ProjectScope = {
        ...scopes.find((item) => item.workspaceId === 'beta-22222222')!,
        instructions: body.instructions ?? '',
        policyOverride: body.policyOverride ?? null,
        revision: 2
      }
      scopes = scopes.map((item) => (item.workspaceId === 'beta-22222222' ? updated : item))
      return dataReply(req.id, updated)
    }
    if (req.path === '/mcp-servers') return dataReply(req.id, { items: [], total: 0 })
    return undefined
  })

  // Open Shared Assistant Settings directly from the PA header without opening the right sidebar first.
  await page.user.click(await screen.findByRole('button', { name: en['personal_assistant.shared_settings.title'] }))
  const dialog = await screen.findByRole('dialog', { name: en['personal_assistant.shared_settings.title'] })
  await page.user.click(within(dialog).getByRole('tab', { name: en['title.projects'] }))

  const projectsRegion = await within(dialog).findByRole('region', { name: en['title.projects'] })
  expect(await within(projectsRegion).findByText('Alpha')).toBeVisible()
  expect(within(projectsRegion).getByText('Beta')).toBeVisible()

  await page.user.click(within(projectsRegion).getByRole('button', { name: en['personal_assistant.project.enable'] }))
  const instructionsInput = await within(projectsRegion).findByLabelText(en['personal_assistant.project.instructions'])
  await page.user.type(instructionsInput, 'Run node --test before replying')
  await page.user.click(
    within(projectsRegion).getByRole('button', { name: en['agent.settings.tooling.permissionMode.auto.title'] })
  )
  await page.user.click(within(projectsRegion).getByRole('button', { name: en['common.save'] }))

  await waitFor(() =>
    expect(
      page.requests.filter(({ method, path }) => method === 'PUT' && path === '/pa/projects/beta-22222222')
    ).toEqual([
      expect.objectContaining({
        body: expect.objectContaining({
          expectedRevision: 1,
          instructions: 'Run node --test before replying',
          policyOverride: { permissionMode: 'auto' }
        })
      })
    ])
  )
})

it('authorizes knowledge bases in SharedAssistantSettings and exposes knowledge tools in Built-in tools', async () => {
  let shared: PaSettings = {
    mcps: [],
    knowledgeBaseIds: [],
    disabledTools: [],
    permissionMode: 'auto',
    skills: []
  }
  const page = await startPersonalAssistant(async (req) => {
    if (req.path === '/pa/settings' && req.method === 'GET') return dataReply(req.id, shared)
    if (req.path === '/pa/settings' && req.method === 'PATCH') {
      shared = { ...shared, ...(req.body as Pick<UpdatePaSettings, 'knowledgeBaseIds'>) }
      return dataReply(req.id, shared)
    }
    if (req.path === '/mcp-servers') return dataReply(req.id, { items: [], total: 0 })
    if (req.path === '/knowledge-bases') {
      return dataReply(req.id, {
        items: [
          { id: 'kb-docs', name: 'Product Docs', itemCount: 12, createdAt: '2026-01-01T00:00:00.000Z' },
          { id: 'kb-runbooks', name: 'Ops Runbooks', itemCount: 4, createdAt: '2026-01-02T00:00:00.000Z' }
        ],
        nextCursor: null
      })
    }
    return undefined
  })

  await page.user.click(await screen.findByRole('button', { name: en['personal_assistant.shared_settings.title'] }))
  const dialog = await screen.findByRole('dialog', { name: en['personal_assistant.shared_settings.title'] })

  await page.user.click(within(dialog).getByRole('tab', { name: en['title.knowledge'] }))
  expect(within(dialog).getByText(en['personal_assistant.shared_settings.knowledge_hint'])).toBeVisible()
  const docsSwitch = await within(dialog).findByRole('switch', { name: 'Product Docs' })
  await waitFor(() => expect(docsSwitch).toBeEnabled())
  expect(docsSwitch).not.toBeChecked()
  await page.user.click(docsSwitch)
  expect(docsSwitch).toBeChecked()

  await page.user.click(within(dialog).getByRole('button', { name: en['common.save'] }))
  await waitFor(() =>
    expect(page.requests.filter(({ method }) => method === 'PATCH')).toEqual([
      expect.objectContaining({
        path: '/pa/settings',
        body: { knowledgeBaseIds: ['kb-docs'] }
      })
    ])
  )

  await page.user.click(within(dialog).getByRole('tab', { name: en['library.config.agent.section.tools.tab.tools'] }))
  expect(await within(dialog).findByRole('switch', { name: en['agent.tools.builtin.kb_search.label'] })).toBeChecked()
})
