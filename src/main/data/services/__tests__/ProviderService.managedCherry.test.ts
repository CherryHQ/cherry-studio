// Load the sibling so it self-registers in the data-service registry (prod loads it via its DataApi handler).
import '@data/services/ProviderRegistryService'
import { setupTestDatabase } from '@test-helpers/db'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { providerService } from '@data/services/ProviderService'
import { CHERRY_CLOUD_PROVIDER_ID, CHERRYAI_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { IpcChannel } from '@shared/IpcChannel'

describe('ProviderService.enableManagedCherryProviders', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    mockMainLoggerService.warn.mockClear()
    vi.mocked(application.get('WindowManager').broadcast).mockClear()
  })

  it('logs the re-enabled ids and tells open windows to refetch providers', async () => {
    await dbh.db.insert(userProviderTable).values([
      { providerId: CHERRYAI_PROVIDER_ID, name: 'CherryAI', orderKey: 'a0', isEnabled: true },
      { providerId: CHERRY_CLOUD_PROVIDER_ID, name: 'CherryAI', orderKey: 'a1', isEnabled: false }
    ])

    expect(providerService.enableManagedCherryProviders()).toEqual([CHERRY_CLOUD_PROVIDER_ID])
    expect(mockMainLoggerService.warn).toHaveBeenCalledWith('Re-enabled disabled managed Cherry providers', {
      providerIds: [CHERRY_CLOUD_PROVIDER_ID]
    })
    expect(application.get('WindowManager').broadcast).toHaveBeenCalledWith(
      IpcChannel.DataApi_DataChanged,
      expect.arrayContaining([
        expect.objectContaining({ endpoint: '/providers', kind: 'membership' }),
        { endpoint: '/providers/:providerId', routeParams: { providerId: CHERRY_CLOUD_PROVIDER_ID } }
      ])
    )
  })

  it('stays silent when nothing was disabled', async () => {
    await dbh.db
      .insert(userProviderTable)
      .values({ providerId: CHERRYAI_PROVIDER_ID, name: 'CherryAI', orderKey: 'a0', isEnabled: true })

    expect(providerService.enableManagedCherryProviders()).toEqual([])
    expect(mockMainLoggerService.warn).not.toHaveBeenCalled()
    expect(application.get('WindowManager').broadcast).not.toHaveBeenCalled()
  })
})
