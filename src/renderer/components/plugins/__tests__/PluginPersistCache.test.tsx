import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PluginScopeProvider } from '@cherrystudio/plugin-sdk/host'
import { usePersistCache } from '@cherrystudio/plugin-sdk/ui'
import { cacheService } from '@data/CacheService'
import { installCacheApiMock } from '@renderer/data/hooks/__tests__/testUtils'
import {
  pluginUiPersistCacheStorageKey,
  readPluginUiPersistCacheValue,
  setPluginUiPersistCacheValue
} from '@renderer/services/plugins/pluginUiPersistCache'

import { CherryPluginUiHostProvider } from '../CherryPluginUiHostProvider'

vi.mock('@renderer/services/plugins/registerBuiltinUiPlugins', () => ({
  getBuiltinUiPlugins: vi.fn(() => [])
}))

function PersistProbe({ pluginId, testId }: { readonly pluginId: string; readonly testId: string }) {
  const [value, setValue] = usePersistCache('draft', 'default')
  return (
    <div>
      <output data-testid={testId}>{String(value)}</output>
      <button type="button" onClick={() => setValue('updated')}>
        set {pluginId}
      </button>
    </div>
  )
}

function installHostApiMocks(): ReturnType<typeof vi.fn> {
  const broadcastSync = installCacheApiMock()
  Object.assign(window.api as Record<string, unknown>, {
    ipcApi: {
      request: vi.fn(async () => []),
      on: vi.fn(() => () => {})
    }
  })
  return broadcastSync
}

describe('plugin usePersistCache bridge', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    window.localStorage.clear()
  })

  it('stores per-plugin keys independently and broadcasts per-plugin updates', () => {
    const broadcastSync = installHostApiMocks()
    const pluginA = 'fixture.persist-isolation-a'
    const pluginB = 'fixture.persist-isolation-b'

    render(
      <CherryPluginUiHostProvider>
        <PluginScopeProvider pluginId={pluginA}>
          <PersistProbe pluginId={pluginA} testId="a" />
        </PluginScopeProvider>
        <PluginScopeProvider pluginId={pluginB}>
          <PersistProbe pluginId={pluginB} testId="b" />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: `set ${pluginA}` }))
    expect(screen.getByTestId('a').textContent).toBe('updated')
    expect(screen.getByTestId('b').textContent).toBe('default')

    const keyA = pluginUiPersistCacheStorageKey(pluginA)
    const keyB = pluginUiPersistCacheStorageKey(pluginB)
    expect(keyA).not.toBe(keyB)
    expect(JSON.parse(window.localStorage.getItem(keyA)!)).toEqual({ draft: 'updated' })
    expect(window.localStorage.getItem(keyB)).toBeNull()
    expect(broadcastSync).toHaveBeenCalledWith({
      type: 'plugin-persist',
      key: keyA,
      value: { draft: 'updated' }
    })
  })

  it('migrates legacy plugin.ui_persist_cache buckets into the per-plugin storage', () => {
    installHostApiMocks()
    const pluginId = 'fixture.persist-legacy'
    cacheService.setPersist('plugin.ui_persist_cache', { [pluginId]: { draft: 'legacy-value' } })

    render(
      <CherryPluginUiHostProvider>
        <PluginScopeProvider pluginId={pluginId}>
          <PersistProbe pluginId={pluginId} testId="legacy" />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    expect(screen.getByTestId('legacy').textContent).toBe('legacy-value')
    expect(cacheService.getPersist('plugin.ui_persist_cache')).toEqual({})
    expect(JSON.parse(window.localStorage.getItem(pluginUiPersistCacheStorageKey(pluginId))!)).toEqual({
      draft: 'legacy-value'
    })
  })

  it('keeps large values and many entries without custom entry/value eviction', () => {
    installHostApiMocks()
    const pluginId = 'fixture.persist-many'
    const storageKey = pluginUiPersistCacheStorageKey(pluginId)
    const largeValue = 'x'.repeat(200 * 1024)

    setPluginUiPersistCacheValue(pluginId, 'large', largeValue)
    for (let index = 0; index < 250; index += 1) {
      setPluginUiPersistCacheValue(pluginId, `entry:${index}`, index)
    }

    expect(readPluginUiPersistCacheValue(pluginId, 'large')).toBe(largeValue)
    expect(readPluginUiPersistCacheValue(pluginId, 'entry:0')).toBe(0)
    expect(readPluginUiPersistCacheValue(pluginId, 'entry:249')).toBe(249)
    expect(JSON.parse(window.localStorage.getItem(storageKey)!).large).toBe(largeValue)
  })
})
