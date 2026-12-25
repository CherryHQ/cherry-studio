import { act, renderHook, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import en from '@renderer/i18n/locales/en-us.json'
import type { PaSettings, UpdatePaSettings } from '@shared/data/api/schemas/paSettings'
import type { InstalledSkill } from '@shared/data/api/schemas/skills'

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
import { alpha, startProjects } from './projectsTestFixture'

vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useDataApi')
vi.mock('@data/DataApiService', async (importActual) => {
  const { installPersonalAssistantTransport } = await import('./personalAssistantTransport')
  installPersonalAssistantTransport()
  return importActual()
})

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

it('saves individual composer changes to shared settings and adopts the returned bindings', async () => {
  let shared: PaSettings = { mcps: ['mcp-report'], disabledTools: [], permissionMode: 'auto', skills: [skill] }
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

it('uses one coordinator settings source when a project is configured before the global PA entry', async () => {
  let shared: PaSettings = { mcps: ['mcp-report'], disabledTools: [], permissionMode: 'auto', skills: [skill] }
  const page = await startProjects(`/app/projects?workspaceId=${alpha.workspaceId}&view=overview`, async (req) => {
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
  const command = commandRequest.getMockImplementation()!
  commandRequest.mockImplementation((route, input) =>
    route === 'skill.reconcile' ? Promise.resolve(commandReply({})) : command(route, input)
  )
  const openSharedSettings = async () => {
    await page.user.click(await screen.findByRole('button', { name: 'Project settings' }))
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
  expect(page.ensures()).toEqual([])
  await page.user.click(within(dialog).getByRole('button', { name: 'Close' }))
  await act(() => page.router.navigate({ to: '/app/personal-assistant', search: {} }))
  expect(await screen.findByText('Global fixed history')).toBeVisible()
  const globalDialog = await openSharedSettings()
  expect(await within(globalDialog).findByRole('switch', { name: 'Report search' })).not.toBeChecked()
  expect(
    within(globalDialog).getByRole('combobox', { name: en['library.config.agent.field.permission_mode.label'] })
  ).toHaveTextContent(en['agent.settings.tooling.permissionMode.default.title'])
  await page.user.click(within(globalDialog).getByRole('tab', { name: 'Skills' }))
  expect(await within(globalDialog).findByRole('switch', { name: 'Report template' })).not.toBeChecked()
  await page.user.click(within(globalDialog).getByRole('tab', { name: 'Built-in tools' }))
  expect(await within(globalDialog).findByRole('switch', { name: 'Read files' })).not.toBeChecked()
  shared = { ...shared, permissionMode: 'auto', mcps: [...shared.mcps, 'mcp-report'] }
  act(() => emitDataChange({ endpoint: '/pa/settings' }))
  await waitFor(() =>
    expect(
      within(globalDialog).getByRole('combobox', { name: en['library.config.agent.field.permission_mode.label'] })
    ).toHaveTextContent(en['agent.settings.tooling.permissionMode.auto.title'])
  )
  await page.user.click(within(globalDialog).getByRole('tab', { name: 'MCP servers' }))
  expect(await within(globalDialog).findByRole('switch', { name: 'Report search' })).toBeChecked()
  expect(page.sends()).toEqual([])
})
