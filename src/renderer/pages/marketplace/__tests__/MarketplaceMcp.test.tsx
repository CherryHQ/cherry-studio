import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import automatioLogo from '@renderer/assets/images/mcp/automatio.svg'
import braveLogo from '@renderer/assets/images/mcp/brave.svg'
import brewserLogo from '@renderer/assets/images/mcp/brewser.svg'
import didiLogo from '@renderer/assets/images/mcp/didi.svg'
import lxmoneLogo from '@renderer/assets/images/mcp/lxmone.svg'
import markdownregistryLogo from '@renderer/assets/images/mcp/markdownregistry.svg'
import qverisLogo from '@renderer/assets/images/mcp/qveris.webp'
import type { useBuiltinMcpCatalog } from '@renderer/hooks/useBuiltinMcpCatalog'
import type { McpProviderKey } from '@renderer/utils/mcpDiscovery'
import { PRESET_MCP_SERVERS } from '@shared/data/presets/mcpServers'
import { BuiltinMcpServerNames } from '@shared/utils/mcp'

import { MarketplaceMcp } from '../MarketplaceMcp'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('@renderer/hooks/useMcpServer', () => ({ useMcpServers: () => ({ addMcpServer: vi.fn() }) }))
vi.mock('@renderer/components/icons/FallbackFavicon', () => ({
  default: ({ hostname, alt, fullBleed }: { hostname: string; alt: string; fullBleed?: boolean }) => (
    <img
      data-testid={`favicon-${hostname}`}
      data-full-bleed={String(Boolean(fullBleed))}
      src={`https://favicon.test/${hostname}`}
      alt={alt}
    />
  )
}))

function Catalog({
  presets = [],
  query = '',
  moreSources = true
}: {
  presets?: ReturnType<typeof useBuiltinMcpCatalog>['presets']
  query?: string
  moreSources?: boolean
}) {
  const [providerKey, setProviderKey] = useState<McpProviderKey>()
  const catalog: ReturnType<typeof useBuiltinMcpCatalog> = {
    presets,
    featured: [],
    mcpServers: [],
    findInstalled: () => undefined,
    add: vi.fn(),
    installFeatured: vi.fn(),
    adding: new Set(),
    isLoading: false,
    error: undefined,
    retry: vi.fn()
  }
  return (
    <MarketplaceMcp
      catalog={catalog}
      query={query}
      moreSources={moreSources}
      active
      providerKey={providerKey}
      onProviderChange={setProviderKey}
    />
  )
}

beforeEach(async () => {
  await i18next.changeLanguage('en-us')
  MockUseCacheUtils.resetMocks()
  localStorage.clear()
})
afterEach(cleanup)

it('configures a provider inside Marketplace and retains its saved API key when reopened', async () => {
  const user = userEvent.setup()
  localStorage.setItem('modelscope_token', 'saved-token')
  render(<Catalog />)
  const configure = screen.getByRole('button', { name: 'Configure: ModelScope' })
  await user.click(configure)
  expect(screen.getByRole('dialog', { name: 'ModelScope' })).toBeVisible()
  const token = await screen.findByDisplayValue('saved-token')
  await user.clear(token)
  await user.type(token, 'replacement-token')
  expect(localStorage.getItem('modelscope_token')).toBe('replacement-token')
  await user.click(screen.getByRole('button', { name: /^Close$/ }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(configure).toHaveFocus()
  await user.click(configure)
  expect(await screen.findByDisplayValue('replacement-token')).toBeVisible()
})

it('explains filesystem configuration before the server is installed', async () => {
  const user = userEvent.setup()
  const filesystem = PRESET_MCP_SERVERS.find((preset) => preset.name === BuiltinMcpServerNames.filesystem)!
  render(<Catalog presets={[filesystem]} moreSources={false} />)

  await user.click(screen.getByText(BuiltinMcpServerNames.filesystem, { exact: true }))

  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByRole('heading', { name: 'Configuration guide' })).toBeVisible()
  expect(dialog.getByText(/first line of Arguments/)).toHaveTextContent('built-in MCP workspace')
  expect(dialog.getByText('WORKSPACE_ROOT=/absolute/path/to/workspace', { exact: true })).toBeVisible()
})

it('renders brand favicons and bundled brand icons for third-party built-in MCP presets', () => {
  const targetNames = new Set<string>([
    BuiltinMcpServerNames.flomo,
    BuiltinMcpServerNames.nowledgeMem,
    BuiltinMcpServerNames.qveris,
    BuiltinMcpServerNames.braveSearch,
    BuiltinMcpServerNames.difyKnowledge,
    BuiltinMcpServerNames.didiMcp,
    BuiltinMcpServerNames.markdownregistry,
    BuiltinMcpServerNames.automatio,
    BuiltinMcpServerNames.brewser,
    BuiltinMcpServerNames.lxmone
  ])
  const brandedPresets = PRESET_MCP_SERVERS.filter((preset) => targetNames.has(preset.name))
  render(<Catalog presets={brandedPresets} moreSources={false} />)

  expect(screen.getByTestId('favicon-flomoapp.com')).toHaveAttribute('data-full-bleed', 'true')
  expect(screen.getByTestId('favicon-mem.nowledge.co')).toHaveAttribute('data-full-bleed', 'true')
  expect(screen.queryByTestId('favicon-qveris.ai')).not.toBeInTheDocument()
  expect(screen.queryByTestId('favicon-brave.com')).not.toBeInTheDocument()
  expect(screen.queryByTestId('favicon-didichuxing.com')).not.toBeInTheDocument()

  const findCard = (name: string) =>
    screen.getByText(name).closest('[data-testid="marketplace-card"]') ??
    screen.getByText(name).parentElement?.parentElement

  for (const [name, expectedSrc] of [
    [BuiltinMcpServerNames.qveris, qverisLogo],
    [BuiltinMcpServerNames.braveSearch, braveLogo],
    [BuiltinMcpServerNames.markdownregistry, markdownregistryLogo],
    [BuiltinMcpServerNames.automatio, automatioLogo],
    [BuiltinMcpServerNames.brewser, brewserLogo],
    [BuiltinMcpServerNames.lxmone, lxmoneLogo],
    [BuiltinMcpServerNames.didiMcp, didiLogo]
  ] as const) {
    const img = findCard(name)?.querySelector('img')
    expect(img).not.toBeNull()
    expect(img).toHaveClass('size-full', 'object-cover')
    expect(img).toHaveAttribute('src', expectedSrc)
  }

  expect(findCard(BuiltinMcpServerNames.difyKnowledge)?.querySelector('svg')).toHaveClass('size-full')
})

it('matches featured MCP presets by provider display name across casing, whitespace, and locales and opens details', async () => {
  const user = userEvent.setup()
  const markdownRegistry = PRESET_MCP_SERVERS.find((preset) => preset.name === BuiltinMcpServerNames.markdownregistry)!
  const filesystem = PRESET_MCP_SERVERS.find((preset) => preset.name === BuiltinMcpServerNames.filesystem)!

  const { rerender } = render(
    <Catalog presets={[markdownRegistry, filesystem]} query="  markdown registry  " moreSources={false} />
  )
  expect(screen.getByText(BuiltinMcpServerNames.markdownregistry, { exact: true })).toBeVisible()
  expect(screen.queryByText(BuiltinMcpServerNames.filesystem, { exact: true })).not.toBeInTheDocument()
  expect(screen.queryByText('No resources found')).not.toBeInTheDocument()

  rerender(<Catalog presets={[markdownRegistry, filesystem]} query="Markdown Registry" moreSources={false} />)
  expect(screen.getByText(BuiltinMcpServerNames.markdownregistry, { exact: true })).toBeVisible()
  expect(screen.queryByText(BuiltinMcpServerNames.filesystem, { exact: true })).not.toBeInTheDocument()

  await user.click(screen.getByText(BuiltinMcpServerNames.markdownregistry, { exact: true }))
  expect(screen.getByRole('dialog', { name: BuiltinMcpServerNames.markdownregistry })).toBeVisible()

  cleanup()
  await i18next.changeLanguage('zh-cn')

  render(<Catalog presets={[markdownRegistry, filesystem]} query="Markdown Registry" moreSources={false} />)
  expect(screen.getByText(BuiltinMcpServerNames.markdownregistry, { exact: true })).toBeVisible()
  expect(screen.queryByText(BuiltinMcpServerNames.filesystem, { exact: true })).not.toBeInTheDocument()
  expect(screen.queryByText('未找到资源')).not.toBeInTheDocument()

  await user.click(screen.getByText(BuiltinMcpServerNames.markdownregistry, { exact: true }))
  expect(screen.getByRole('dialog', { name: BuiltinMcpServerNames.markdownregistry })).toBeVisible()
})

it('preserves internal name and localized description matching, empty state, and query reset', async () => {
  const markdownRegistry = PRESET_MCP_SERVERS.find((preset) => preset.name === BuiltinMcpServerNames.markdownregistry)!
  const filesystem = PRESET_MCP_SERVERS.find((preset) => preset.name === BuiltinMcpServerNames.filesystem)!

  const { rerender } = render(
    <Catalog presets={[markdownRegistry, filesystem]} query="markdownregistry" moreSources={false} />
  )
  expect(screen.getByText(BuiltinMcpServerNames.markdownregistry, { exact: true })).toBeVisible()
  expect(screen.queryByText(BuiltinMcpServerNames.filesystem, { exact: true })).not.toBeInTheDocument()

  rerender(<Catalog presets={[markdownRegistry, filesystem]} query="agent skills" moreSources={false} />)
  expect(screen.getByText(BuiltinMcpServerNames.markdownregistry, { exact: true })).toBeVisible()
  expect(screen.queryByText(BuiltinMcpServerNames.filesystem, { exact: true })).not.toBeInTheDocument()

  rerender(<Catalog presets={[markdownRegistry, filesystem]} query="no-such-mcp-server" moreSources={false} />)
  expect(screen.getByText('No resources found')).toBeVisible()
  expect(screen.queryByText(BuiltinMcpServerNames.markdownregistry, { exact: true })).not.toBeInTheDocument()
  expect(screen.queryByText(BuiltinMcpServerNames.filesystem, { exact: true })).not.toBeInTheDocument()

  rerender(<Catalog presets={[markdownRegistry, filesystem]} query="" moreSources={false} />)
  expect(screen.getByText(BuiltinMcpServerNames.markdownregistry, { exact: true })).toBeVisible()
  expect(screen.getByText(BuiltinMcpServerNames.filesystem, { exact: true })).toBeVisible()

  cleanup()
  await i18next.changeLanguage('zh-cn')

  const { rerender: rerenderZh } = render(
    <Catalog presets={[markdownRegistry, filesystem]} query="智能体技能" moreSources={false} />
  )
  expect(screen.getByText(BuiltinMcpServerNames.markdownregistry, { exact: true })).toBeVisible()
  expect(screen.queryByText(BuiltinMcpServerNames.filesystem, { exact: true })).not.toBeInTheDocument()

  rerenderZh(<Catalog presets={[markdownRegistry, filesystem]} query="no-such-mcp-server" moreSources={false} />)
  expect(screen.getByText('未找到资源')).toBeVisible()
  expect(screen.queryByText(BuiltinMcpServerNames.markdownregistry, { exact: true })).not.toBeInTheDocument()
  expect(screen.queryByText(BuiltinMcpServerNames.filesystem, { exact: true })).not.toBeInTheDocument()
})
