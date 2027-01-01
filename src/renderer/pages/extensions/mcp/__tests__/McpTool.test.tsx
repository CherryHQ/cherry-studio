import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { beforeEach, expect, it, vi } from 'vitest'

import type { McpTool } from '@cherrystudio/protocol/domain/mcp'
import en from '@renderer/i18n/locales/en-us.json'
import type { McpServer } from '@shared/data/types/mcpServer'

vi.unmock('@cherrystudio/ui')
vi.unmock('react-i18next')

import McpToolsSection from '../McpTool'

const i18n = createInstance()
await i18n.init({ lng: 'en-US', keySeparator: false, resources: { 'en-US': { translation: en } } })

const tool: McpTool = {
  id: 'search-tool',
  name: 'search',
  description: 'Search reports',
  type: 'mcp',
  serverId: 'origin',
  serverName: 'Origin',
  inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Search terms' } } }
}
let server: McpServer

const panel = (searchText = '', entry = tool) => {
  return (
    <I18nextProvider i18n={i18n}>
      <McpToolsSection
        tools={[entry]}
        server={server}
        searchText={searchText}
        onChange={(entry, field, value) => {
          const settings = { ...server.toolSettings?.[entry.name] }
          if (value === null) delete settings[field]
          else settings[field] = value
          server = { ...server, toolSettings: { [entry.name]: settings } }
        }}
      />
    </I18nextProvider>
  )
}

beforeEach(() => {
  server = {
    id: tool.serverId,
    name: tool.serverName,
    isActive: true,
    toolSettings: { [tool.name]: { autoApprove: false } }
  }
})

it('keeps tool enablement and auto approval working through the shared table', async () => {
  const user = userEvent.setup()
  const view = render(panel())
  const enableLabel = 'Enable Tool: search'
  const autoApproveLabel = 'Auto Approve: search'
  expect(screen.getByRole('switch', { name: enableLabel })).toBeChecked()
  await user.click(screen.getByRole('switch', { name: autoApproveLabel }))
  view.rerender(panel())
  expect(screen.getByRole('switch', { name: autoApproveLabel })).toBeChecked()
  await user.click(screen.getByRole('switch', { name: enableLabel }))
  view.rerender(panel())
  expect(screen.getByRole('switch', { name: enableLabel })).not.toBeChecked()
  expect(screen.getByRole('switch', { name: autoApproveLabel })).toBeDisabled()
  await user.click(screen.getByRole('switch', { name: enableLabel }))
  view.rerender(panel())
  expect(screen.getByRole('switch', { name: autoApproveLabel })).toBeEnabled()
  expect(screen.getByRole('switch', { name: autoApproveLabel })).toBeChecked()
})

it('lets the user turn off a confirmation that the plugin market asks for', async () => {
  const user = userEvent.setup()
  server = { ...server, toolSettings: {}, confirmTools: ['*'] }
  const view = render(panel())
  const autoApprove = () => screen.getByRole('switch', { name: 'Auto Approve: search' })
  expect(autoApprove()).not.toBeChecked()
  expect(autoApprove()).toBeEnabled()
  await user.click(autoApprove())
  view.rerender(panel())
  expect(autoApprove()).toBeChecked()
  await user.click(screen.getByRole('button', { name: 'Reset to default: Auto Approve: search' }))
  view.rerender(panel())
  expect(autoApprove()).not.toBeChecked()
})

it('resets one tool field at a time and shows the saved auto preference while disabled', async () => {
  const user = userEvent.setup()
  const view = render(panel())
  await user.click(screen.getByRole('switch', { name: 'Enable Tool: search' }))
  view.rerender(panel())
  await user.click(screen.getByRole('button', { name: 'Reset to default: Auto Approve: search' }))
  view.rerender(panel())
  expect(server.toolSettings?.search).toEqual({ enabled: false })
  expect(screen.getByRole('switch', { name: 'Auto Approve: search' })).toBeChecked()
  await user.click(screen.getByRole('button', { name: 'Reset to default: Enable Tool: search' }))
  view.rerender(panel())
  expect(screen.getByRole('switch', { name: 'Enable Tool: search' })).toBeChecked()
})

it('retains schema expansion and search filtering', async () => {
  const user = userEvent.setup()
  const view = render(panel())
  await user.click(screen.getByRole('button', { name: 'Expand row' }))
  expect(screen.getByText('Search terms')).toBeInTheDocument()
  view.rerender(panel('missing'))
  expect(screen.queryByText('search', { exact: true })).not.toBeInTheDocument()
  expect(screen.getByText('No results')).toBeInTheDocument()
})

it('searches MCP titles, keeps wire names visible and falls back to annotation titles', async () => {
  const entry = { ...tool, title: 'Browse library', annotations: { title: 'Explore library' } }
  const view = render(panel('browse', entry))
  expect(screen.getByText('Browse library')).toBeVisible()
  expect(screen.getByText('search')).toBeVisible()
  await userEvent.click(screen.getByRole('switch', { name: /enable tool.*browse library/i }))
  expect(server.toolSettings?.search.enabled).toBe(false)
  view.rerender(panel('search', { ...entry, title: '  ' }))
  expect(screen.getByText('Explore library')).toBeVisible()
})
