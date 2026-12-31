import { mockPreferenceState } from '@test-mocks/renderer/PreferenceService'
import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import type { LocalRuntimeEntity } from '@shared/data/api/schemas/localRuntimes'

import { LocalAgentDirectory } from '../LocalAgentDirectory'

function setDirectoryData(runtimes: LocalRuntimeEntity[]) {
  mockUseQuery.mockImplementation((queryPath) => {
    if (queryPath === '/local-runtimes') {
      return {
        data: { items: runtimes },
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        refetch: vi.fn().mockResolvedValue(undefined),
        mutate: vi.fn().mockResolvedValue({ items: runtimes })
      }
    }
    if (queryPath === '/agents') {
      return {
        data: { items: [], total: 0, page: 1 },
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        refetch: vi.fn().mockResolvedValue(undefined),
        mutate: vi.fn().mockResolvedValue({ items: [], total: 0, page: 1 })
      }
    }
    return {
      data: undefined,
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      refetch: vi.fn().mockResolvedValue(undefined),
      mutate: vi.fn().mockResolvedValue(undefined)
    }
  })
}

const navigation = vi.hoisted(() => ({ search: { id: 'claude' }, navigate: vi.fn() }))
vi.mock('@tanstack/react-router', () => ({
  useSearch: () => navigation.search,
  useNavigate: () => navigation.navigate
}))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() }, useIpcOn: vi.fn() }))
vi.mock('@renderer/hooks/useModel', () => ({ useModels: () => ({ models: [] }) }))
vi.mock('@renderer/hooks/useProvider', () => ({
  useProviders: () => ({ providers: [] }),
  getProviderDisplayName: (provider: { name: string }) => provider.name
}))
vi.unmock('@cherrystudio/ui')

beforeEach(() => {
  mockPreferenceState.set('feature.code_cli.configs', {})
  navigation.search = { id: 'claude' }
  MockUseDataApiUtils.resetMocks()
  setDirectoryData([])
  vi.mocked(ipcApi.request).mockImplementation(async (route) =>
    route === 'code_cli.get_available_terminals'
      ? []
      : route === 'ai.local_agents.detect'
        ? [{ presetId: 'claude', path: '/usr/local/bin/claude' }]
        : { models: [] }
  )
})

it('keeps enabled Agents first and applies the saved order within each status', async () => {
  mockPreferenceState.set('feature.code_cli.agent_order', ['cli:openclaw', 'copilot', 'codex', 'removed-agent', 'kilo'])
  setDirectoryData([
    {
      id: 'rt-kilo',
      runtimeId: 'rt-kilo',
      name: 'Kilo',
      providerId: 'kilo-provider',
      presetId: 'kilo',
      enabled: true,
      args: [],
      env: {},
      createdAt: '',
      updatedAt: ''
    }
  ])
  vi.mocked(ipcApi.request).mockImplementation(async (route) =>
    route === 'ai.local_agents.detect'
      ? [
          { presetId: 'openclaw', source: 'system', path: '/usr/local/bin/openclaw' },
          { presetId: 'codex', source: 'system', path: '/usr/local/bin/codex' },
          { presetId: 'copilot', source: 'system', path: '/usr/local/bin/copilot' }
        ]
      : { models: [] }
  )
  render(<LocalAgentDirectory />)
  await waitFor(() => {
    const names = within(screen.getByRole('complementary'))
      .getAllByRole('button', { name: / · |^(OpenClaw|DeepSeek Harness)$/ })
      .map((button) => button.textContent)
    expect(names.slice(0, 4)).toEqual(['Kilo', 'OpenClaw', 'GitHub Copilot', 'Codex'])
  })
  const rows = within(screen.getByRole('complementary')).getAllByRole('button', {
    name: / · |^(OpenClaw|DeepSeek Harness)$/
  })
  expect(rows[4]).toHaveAccessibleName(/^Cursor ·/)
  expect(rows[5]).toHaveAccessibleName(/^Claude Code ·/)
})

it.each([
  ['deepseek-harness', 'DeepSeek Harness'],
  ['openclaw', 'OpenClaw']
])('opens existing %s links as one ACP entry and preserves its saved order', async (id, name) => {
  navigation.search = { id: `cli:${id}` }
  mockPreferenceState.set('feature.code_cli.agent_order', [`cli:${id}`, 'claude'])
  vi.mocked(ipcApi.request).mockImplementation(async (route) =>
    route === 'ai.local_agents.detect'
      ? ([{ presetId: id, source: 'system', path: `/usr/local/bin/${id}` }] as never)
      : ([] as never)
  )
  render(<LocalAgentDirectory />)
  expect(await screen.findByRole('heading', { name })).toBeVisible()
  expect(screen.getByRole('switch')).not.toBeChecked()
  const rows = within(screen.getByRole('complementary')).getAllByRole('button', { name: / · |^OpenClaw$/ })
  expect(rows[0].getAttribute('aria-label')?.split(' · ')[0]).toBe(name)
  expect(rows.filter((row) => row.getAttribute('aria-label')?.startsWith(name))).toHaveLength(1)
})
