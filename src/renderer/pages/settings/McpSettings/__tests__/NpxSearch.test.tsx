import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import NpxSearch from '../NpxSearch'

const mocks = vi.hoisted(() => ({
  npxFinder: vi.fn(),
  addMcpServer: vi.fn()
}))

vi.mock('npx-scope-finder', () => ({ npxFinder: mocks.npxFinder }))

vi.mock('@renderer/hooks/useMcpServer', () => ({
  useMcpServers: () => ({ addMcpServer: mocks.addMcpServer, mcpServers: [{ id: 'installed-id', name: 'inspector' }] })
}))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<object>()
  return { ...actual, useTranslation: () => ({ t: (key: string) => key }) }
})

describe('NpxSearch result actions', () => {
  beforeEach(() => {
    mocks.npxFinder.mockReset().mockResolvedValue([
      { name: '@modelcontextprotocol/inspector', description: 'Inspector', version: '1.0.0' },
      { name: '@modelcontextprotocol/fetch', description: 'Fetch', version: '1.0.0' }
    ])
  })

  it('names the installed result button by its state and keeps the add button named as add', async () => {
    render(<NpxSearch />)

    const installed = await screen.findByRole('button', { name: 'settings.mcp.npx_list.installed' })
    expect(installed).toBeDisabled()

    const add = screen.getByRole('button', { name: 'common.add' })
    expect(add).toBeEnabled()
  })
})
