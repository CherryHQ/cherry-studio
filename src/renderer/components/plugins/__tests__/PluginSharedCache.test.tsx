import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PluginScopeProvider } from '@cherrystudio/plugin-sdk/host'
import { useSharedCache } from '@cherrystudio/plugin-sdk/ui'
import { cacheService } from '@data/CacheService'
import { installCacheApiMock } from '@renderer/data/hooks/__tests__/testUtils'
import { pluginUiSharedCacheKey } from '@renderer/services/plugins/pluginUiSharedCache'
import { clearPluginUiCaches } from '@renderer/services/plugins/uiPluginRegistry'

import { CherryPluginUiHostProvider } from '../CherryPluginUiHostProvider'

vi.unmock('@data/CacheService')
vi.unmock('@data/hooks/useCache')
vi.mock('@renderer/services/plugins/registerBuiltinUiPlugins', () => ({
  getBuiltinUiPlugins: vi.fn(() => [])
}))

function SharedCacheProbe({ pluginId, testId }: { readonly pluginId: string; readonly testId: string }) {
  const [value, setValue] = useSharedCache('selected', 'default')
  return (
    <div data-testid={pluginId}>
      <output data-testid={testId}>{value}</output>
      <button type="button" onClick={() => setValue('updated')}>
        set {pluginId}
      </button>
    </div>
  )
}

function installHostApiMocks(): void {
  installCacheApiMock()
  Object.assign(window.api as Record<string, unknown>, {
    ipcApi: {
      request: vi.fn(async () => []),
      on: vi.fn(() => () => {})
    }
  })
}

describe('plugin useSharedCache bridge', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    window.localStorage.clear()
  })

  it('syncs values across consumers of one plugin without leaking across plugins', () => {
    installHostApiMocks()
    const pluginA = 'fixture.shared-a'
    const pluginB = 'fixture.shared-b'
    cacheService.setShared(pluginUiSharedCacheKey(pluginA), {})
    cacheService.setShared(pluginUiSharedCacheKey(pluginB), {})

    render(
      <CherryPluginUiHostProvider>
        <PluginScopeProvider pluginId={pluginA}>
          <SharedCacheProbe pluginId={pluginA} testId="a" />
        </PluginScopeProvider>
        <PluginScopeProvider pluginId={pluginA}>
          <SharedCacheProbe pluginId={`${pluginA}-second`} testId="a-second" />
        </PluginScopeProvider>
        <PluginScopeProvider pluginId={pluginB}>
          <SharedCacheProbe pluginId={pluginB} testId="b" />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    expect(screen.getByTestId('a').textContent).toBe('default')
    expect(screen.getByTestId('b').textContent).toBe('default')

    fireEvent.click(screen.getByRole('button', { name: `set ${pluginA}` }))

    expect(screen.getByTestId('a').textContent).toBe('updated')
    expect(screen.getByTestId('a-second').textContent).toBe('updated')
    expect(screen.getByTestId('b').textContent).toBe('default')
    expect(cacheService.getShared(pluginUiSharedCacheKey(pluginA))).toEqual({ selected: 'updated' })
    expect(cacheService.getShared(pluginUiSharedCacheKey(pluginB))).toEqual({})
  })

  it('clears one plugin bucket and resets its active consumers without touching others', () => {
    installHostApiMocks()
    const pluginA = 'fixture.clear-a'
    const pluginB = 'fixture.clear-b'
    cacheService.setShared(pluginUiSharedCacheKey(pluginA), { selected: 'a-value' })
    cacheService.setShared(pluginUiSharedCacheKey(pluginB), { selected: 'b-value' })

    render(
      <CherryPluginUiHostProvider>
        <PluginScopeProvider pluginId={pluginA}>
          <SharedCacheProbe pluginId={pluginA} testId="a" />
        </PluginScopeProvider>
        <PluginScopeProvider pluginId={pluginB}>
          <SharedCacheProbe pluginId={pluginB} testId="b" />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    expect(screen.getByTestId('a').textContent).toBe('a-value')
    expect(screen.getByTestId('b').textContent).toBe('b-value')

    act(() => clearPluginUiCaches(pluginA))

    expect(screen.getByTestId('a').textContent).toBe('default')
    expect(screen.getByTestId('b').textContent).toBe('b-value')
    expect(cacheService.getShared(pluginUiSharedCacheKey(pluginA))).toEqual({})
    expect(cacheService.getShared(pluginUiSharedCacheKey(pluginB))).toEqual({ selected: 'b-value' })
  })
})
