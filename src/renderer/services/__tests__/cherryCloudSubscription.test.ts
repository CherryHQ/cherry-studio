import { beforeEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import i18n from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'
import { cherryCloudErrorCodes } from '@shared/ipc/errors/cherryCloud'

import { startCherryCloudSubscription } from '../cherryCloudSubscription'

const request = vi.mocked(window.api.ipcApi.request)

beforeEach(() => {
  vi.clearAllMocks()
  cacheService.setPersist('ui.cherry_cloud.subscribe_prompt_seen', false)
  request.mockResolvedValue({ ok: true, data: { outcome: 'opened' } })
})

describe('startCherryCloudSubscription', () => {
  it('sends one subscription command and dismisses the Subscribe dot', async () => {
    await startCherryCloudSubscription()

    expect(cacheService.getPersist('ui.cherry_cloud.subscribe_prompt_seen')).toBe(true)
    expect(request.mock.calls).toEqual([['cherry_cloud.subscription.start', undefined]])
  })

  it('keeps the reminder when sign-in is cancelled', async () => {
    request.mockResolvedValue({ ok: true, data: { outcome: 'not-opened' } })

    await startCherryCloudSubscription()

    expect(cacheService.getPersist('ui.cherry_cloud.subscribe_prompt_seen')).toBe(false)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('leaves overlapping clicks to the Main owner instead of managing window intents', async () => {
    const completion = Promise.withResolvers<{ ok: true; data: { outcome: 'opened' } }>()
    request.mockReturnValue(completion.promise)
    const first = startCherryCloudSubscription()
    const second = startCherryCloudSubscription()
    expect(request.mock.calls).toEqual([
      ['cherry_cloud.subscription.start', undefined],
      ['cherry_cloud.subscription.start', undefined]
    ])
    completion.resolve({ ok: true, data: { outcome: 'opened' } })
    await Promise.all([first, second])
    expect(toast.error).not.toHaveBeenCalled()
  })

  it.each([
    [cherryCloudErrorCodes.UPGRADE_REQUIRED, 'settings.provider.cherry_cloud.upgrade_required'],
    [cherryCloudErrorCodes.LOGIN_SERVICE_UNAVAILABLE, 'error.http.503'],
    [cherryCloudErrorCodes.PORTAL_OPEN_FAILED, 'settings.subscription.open_portal_failed'],
    ['INTERNAL_ERROR', 'settings.provider.cherry_cloud.sign_in_failed']
  ])('shows the existing localized error for %s', async (code, title) => {
    request.mockResolvedValue({ ok: false, error: { code, message: 'request failed' } })

    await expect(startCherryCloudSubscription()).resolves.toBeUndefined()

    expect(toast.error).toHaveBeenCalledWith({ key: 'cherry-cloud-subscription', title: i18n.t(title) })
    expect(cacheService.getPersist('ui.cherry_cloud.subscribe_prompt_seen')).toBe(false)
  })
})
