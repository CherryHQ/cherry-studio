// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { mockPreferenceService } from '@test-mocks/renderer/PreferenceService'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import { preferenceService } from '@data/PreferenceService'
import { MandatoryGateProvider } from '@renderer/components/MandatoryGateProvider'
import { OnboardingGuideHost } from '@renderer/components/onboarding'
import { ipcApi } from '@renderer/ipc'
import { BuiltinMcpServerNames } from '@shared/utils/mcp'

import { extensionsNavGuide, hasPersistedExtensionsForNavGuide } from '../extensionsNavGuide'

vi.unmock('@cherrystudio/ui')

const TARGET_RECT = {
  x: 8,
  y: 260,
  width: 154,
  height: 36,
  top: 260,
  left: 8,
  right: 162,
  bottom: 296,
  toJSON: () => ({})
} as DOMRect

function createSidebarTarget(onClick = vi.fn()): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.setAttribute('data-ui', 'sidebar.extensions part:menu-item')
  button.textContent = 'Extensions'
  button.getBoundingClientRect = () => TARGET_RECT
  button.addEventListener('click', onClick)
  document.body.appendChild(button)
  return button
}

function setupPersistedState({
  mcpServers = [],
  skills = [],
  plugins = [],
  skillSources = []
}: {
  mcpServers?: Array<Record<string, unknown>>
  skills?: Array<Record<string, unknown>>
  plugins?: Array<Record<string, unknown>>
  skillSources?: Array<Record<string, unknown>>
} = {}) {
  vi.mocked(dataApiService.get).mockImplementation(async (path: string) => {
    if (path === '/mcp-servers') return { items: mcpServers } as never
    if (path === '/skills') return skills as never
    return undefined as never
  })
  vi.spyOn(ipcApi, 'request').mockImplementation(async (route: string) => {
    if (route === 'plugin.catalog') return plugins
    return undefined
  })
  vi.mocked(preferenceService.get).mockImplementation(async (key: string) => {
    if (key === 'ui.marketplace.skill_sources') return skillSources as never
    return null
  })
}

describe('extensionsNavGuide', () => {
  beforeEach(async () => {
    vi.restoreAllMocks()
    await i18next.changeLanguage('en-us')
    MockUseCacheUtils.resetMocks()
    MockDataApiUtils.resetMocks()
    mockPreferenceService._resetMockState()
    document.body.innerHTML = ''
    MockUseCacheUtils.setPersistCacheValue('ui.extensions.nav_guide_seen', false)
  })

  afterEach(() => {
    cleanup()
    document.body.innerHTML = ''
  })

  it.each([
    ...[BuiltinMcpServerNames.kling, BuiltinMcpServerNames.klingCn, 'custom-http'].map((name) => ({
      name: `${name} (protocol HTTP MCP)`,
      state: { mcpServers: [{ id: 'mcp-1', name, type: 'streamableHttp', installSource: 'protocol' }] }
    })),
    {
      name: 'non-builtin MCP server',
      state: {
        mcpServers: [{ id: 'mcp-1', name: 'my-mcp', installSource: 'manual' }]
      }
    },
    {
      name: 'non-builtin Skill',
      state: {
        skills: [{ id: 'skill-1', name: 'my-skill', source: 'local' }]
      }
    },
    {
      name: 'installed external Plugin',
      state: {
        plugins: [{ id: 'plug-1', builtin: false, installState: 'installed-enabled' }]
      }
    },
    {
      name: 'custom skill subscription source',
      state: {
        skillSources: [{ id: 'src-1', url: 'https://example.com/feed.json' }]
      }
    }
  ])('shows spotlight cutout and single guide card for upgraded user with $name', async ({ state }) => {
    createSidebarTarget()
    setupPersistedState(state)

    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[extensionsNavGuide]} />
      </MandatoryGateProvider>
    )

    await waitFor(() => {
      expect(MockUseCacheUtils.getPersistCacheValue('ui.extensions.nav_guide_seen')).toBe(false)
      expect(screen.getByText('MCP, Skills & Plugins moved here')).toBeVisible()
    })
    expect(
      screen.getByText('Manage MCP, Skills, and Plugins from Extensions. Drag to reorder or right-click to unpin.')
    ).toBeVisible()
    expect(screen.getByRole('button', { name: 'Got it' })).toBeVisible()

    const cutout = screen.getByTestId('extensions-nav-guide-cutout')
    expect(cutout).toHaveClass('pointer-events-none', 'rounded-full')
    expect(cutout).toHaveStyle({
      left: '4px',
      top: '256px',
      width: '162px',
      height: '44px'
    })
  })

  it.each(['manual', 'ai_assisted', 'plugin'] as const)(
    'counts %s MCP installations even with a preset name',
    (installSource) => {
      const mcpServers = [{ name: BuiltinMcpServerNames.kling, installSource }]
      expect(hasPersistedExtensionsForNavGuide({ mcpServers, skills: [], plugins: [], skillSources: [] })).toBe(true)
    }
  )

  it.each([undefined, 'unknown'] as const)('falls back to the MCP name when installSource is %s', (installSource) => {
    const isEligible = (name: string) =>
      hasPersistedExtensionsForNavGuide({
        mcpServers: [{ name, installSource }],
        skills: [],
        plugins: [],
        skillSources: []
      })

    expect(isEligible(BuiltinMcpServerNames.browser)).toBe(false)
    expect(isEligible('custom-mcp')).toBe(true)
  })

  it('stays hidden for a fresh install with only builtin state and marks seen', async () => {
    createSidebarTarget()
    setupPersistedState({
      mcpServers: [
        { id: 'builtin-1', name: 'Preset MCP', installSource: 'builtin' },
        { id: 'builtin-kling', name: BuiltinMcpServerNames.kling, type: 'streamableHttp', installSource: 'builtin' },
        {
          id: 'builtin-kling-cn',
          name: BuiltinMcpServerNames.klingCn,
          type: 'streamableHttp',
          installSource: 'builtin'
        },
        { id: 'builtin-browser', name: BuiltinMcpServerNames.browser, type: 'inMemory', installSource: 'builtin' }
      ],
      skills: [{ id: 'skill-creator', name: 'skill-creator', source: 'builtin' }],
      plugins: [{ id: 'builtin-plug', builtin: true, installState: 'installed-enabled' }],
      skillSources: []
    })

    const { unmount } = render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[extensionsNavGuide]} />
      </MandatoryGateProvider>
    )

    await waitFor(() => {
      expect(MockUseCacheUtils.getPersistCacheValue('ui.extensions.nav_guide_seen')).toBe(true)
    })
    expect(screen.queryByText('MCP, Skills & Plugins moved here')).not.toBeInTheDocument()
    expect(screen.queryByTestId('extensions-nav-guide-cutout')).not.toBeInTheDocument()

    // Even after installing an extension later, the fresh install must never see the migration guide.
    unmount()
    setupPersistedState({
      mcpServers: [{ id: 'mcp-new', name: 'custom-mcp', installSource: 'manual' }]
    })

    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[extensionsNavGuide]} />
      </MandatoryGateProvider>
    )

    await waitFor(() => {
      expect(vi.mocked(dataApiService.get)).toHaveBeenCalledTimes(2)
    })
    expect(screen.queryByText('MCP, Skills & Plugins moved here')).not.toBeInTheDocument()
  })

  it('persists dismissal via ui.extensions.nav_guide_seen and stays gone on remount', async () => {
    const user = userEvent.setup()
    createSidebarTarget()
    setupPersistedState({
      skills: [{ id: 'skill-1', name: 'my-skill', source: 'local' }]
    })

    const { unmount } = render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[extensionsNavGuide]} />
      </MandatoryGateProvider>
    )

    await user.click(await screen.findByRole('button', { name: 'Got it' }))

    expect(screen.queryByText('MCP, Skills & Plugins moved here')).not.toBeInTheDocument()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.extensions.nav_guide_seen')).toBe(true)

    unmount()
    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[extensionsNavGuide]} />
      </MandatoryGateProvider>
    )
    expect(screen.queryByText('MCP, Skills & Plugins moved here')).not.toBeInTheDocument()
  })

  it('stays hidden without probing or marking seen while sidebar target is unmounted, then appears when mounted', async () => {
    setupPersistedState({
      skills: [{ id: 'skill-1', name: 'my-skill', source: 'local' }]
    })

    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[extensionsNavGuide]} />
      </MandatoryGateProvider>
    )

    expect(vi.mocked(dataApiService.get)).not.toHaveBeenCalled()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.extensions.nav_guide_seen')).toBe(false)
    expect(screen.queryByText('MCP, Skills & Plugins moved here')).not.toBeInTheDocument()

    createSidebarTarget()

    expect(await screen.findByText('MCP, Skills & Plugins moved here')).toBeVisible()
  })

  it('does not mark seen when a persisted-state probe fails transiently', async () => {
    createSidebarTarget()
    vi.mocked(dataApiService.get).mockImplementation(async (path: string) => {
      if (path === '/mcp-servers') throw new Error('db not ready')
      if (path === '/skills') return [] as never
      return undefined as never
    })
    vi.spyOn(ipcApi, 'request').mockResolvedValue([])
    vi.mocked(preferenceService.get).mockResolvedValue([] as never)

    render(
      <MandatoryGateProvider open={false}>
        <OnboardingGuideHost guides={[extensionsNavGuide]} />
      </MandatoryGateProvider>
    )

    await waitFor(() => {
      expect(vi.mocked(dataApiService.get)).toHaveBeenCalledWith('/mcp-servers')
    })
    await Promise.resolve()

    expect(screen.queryByText('MCP, Skills & Plugins moved here')).not.toBeInTheDocument()
    expect(MockUseCacheUtils.getPersistCacheValue('ui.extensions.nav_guide_seen')).toBe(false)
  })
})
