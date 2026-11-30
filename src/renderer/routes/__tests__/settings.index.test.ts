import { afterEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import { preferenceService } from '@data/PreferenceService'

import { Route } from '../settings.index'

describe('Settings index', () => {
  afterEach(() => {
    cacheService.setPersist('settings.last_visited_page', null)
    vi.restoreAllMocks()
  })

  it.each([
    { enabled: false, lastPage: '/settings/general', expected: '/settings/profile' },
    { enabled: true, lastPage: '/settings/general', expected: '/settings/general' },
    { enabled: true, lastPage: '/settings/removed', expected: '/settings/profile' },
    { enabled: true, lastPage: null, expected: '/settings/profile' }
  ])(
    'opens $expected with remember enabled=$enabled and last page=$lastPage',
    async ({ enabled, lastPage, expected }) => {
      vi.spyOn(preferenceService, 'get').mockResolvedValue(enabled)
      cacheService.setPersist('settings.last_visited_page', lastPage)

      await expect(Route.options.beforeLoad?.({} as never)).rejects.toMatchObject({ options: { to: expected } })
    }
  )
})
