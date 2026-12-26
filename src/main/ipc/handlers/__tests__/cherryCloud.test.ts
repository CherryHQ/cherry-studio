import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const service = vi.hoisted(() => ({
  startLogin: vi.fn(),
  cancelLogin: vi.fn(),
  startSubscription: vi.fn(),
  openAmdEntry: vi.fn()
}))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

import {
  CherryCloudAmdEntryError,
  CherryCloudLoginUnavailableError,
  CherryCloudPortalOpenError,
  CherryCloudSignInFailureError,
  CherryCloudUpgradeRequiredError
} from '@main/services/cherryCloud/CherryCloudService'
import { cherryCloudErrorCodes } from '@shared/ipc/errors/cherryCloud'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { cherryCloudHandlers } from '../cherryCloud'

describe('cherryCloudHandlers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockApplicationUtils.setService('CherryCloudService', service)
  })
  afterEach(() => MockApplicationUtils.resetServices())

  it.each([
    [new CherryCloudLoginUnavailableError(), cherryCloudErrorCodes.LOGIN_SERVICE_UNAVAILABLE],
    [new CherryCloudUpgradeRequiredError(), cherryCloudErrorCodes.UPGRADE_REQUIRED]
  ])('preserves typed login failures across IPC: %s', async (failure, code) => {
    service.startLogin.mockRejectedValueOnce(failure)
    const error = await cherryCloudHandlers['cherry_cloud.login.start'](undefined, { senderId: 'w1' }).catch(
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(IpcError)
    expect(error).toHaveProperty('code', code)
    expect(error).toMatchObject({ message: failure.message, data: failure.failure })
  })
  it.each([
    [new CherryCloudLoginUnavailableError(), cherryCloudErrorCodes.LOGIN_SERVICE_UNAVAILABLE],
    [new CherryCloudUpgradeRequiredError(), cherryCloudErrorCodes.UPGRADE_REQUIRED],
    [new CherryCloudPortalOpenError(new Error('browser failed')), cherryCloudErrorCodes.PORTAL_OPEN_FAILED]
  ])('preserves subscription failure categories across IPC: %s', async (failure, code) => {
    service.startSubscription.mockRejectedValueOnce(failure)
    const error = await cherryCloudHandlers['cherry_cloud.subscription.start'](undefined, { senderId: 'w1' }).catch(
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(IpcError)
    expect(error).toHaveProperty('code', code)
    expect(service.startSubscription).toHaveBeenCalledWith('w1')
  })
  it.each([
    [new CherryCloudLoginUnavailableError(), cherryCloudErrorCodes.LOGIN_SERVICE_UNAVAILABLE],
    [new CherryCloudAmdEntryError('request failed (404)'), cherryCloudErrorCodes.AMD_ENTRY_FAILED]
  ])('tells the renderer why an AMD entry could not open: %s', async (failure, code) => {
    service.openAmdEntry.mockRejectedValueOnce(failure)
    const error = await cherryCloudHandlers['cherry_cloud.amd_entry.open'](
      { modelId: 'amd/qwen' },
      { senderId: 'w1' }
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(IpcError)
    expect(error).toHaveProperty('code', code)
    expect(service.openAmdEntry).toHaveBeenCalledWith('w1', 'amd/qwen')
  })
  it.each([
    ['cherry_cloud.login.start', service.startLogin, 'authorization'],
    ['cherry_cloud.login.cancel', service.cancelLogin, undefined]
  ] as const)('redacts unknown synchronous failures from %s', async (route, invoke, phase) => {
    invoke.mockImplementationOnce(() => {
      throw new TypeError('TOKEN_MARKER')
    })
    const caught = await cherryCloudHandlers[route](undefined, { senderId: 'w1' }).catch((error: unknown) => error)
    expect(IpcError.from(caught).toJSON()).toEqual({
      code: 'CHERRY_CLOUD_SIGN_IN_FAILED',
      message: 'Cherry Cloud sign-in failed',
      data: phase ? { reason: 'unknown', phase } : { reason: 'unknown' }
    })
  })

  it.each(['cherry_cloud.login.start', 'cherry_cloud.login.cancel'] as const)(
    'carries safe classified data for %s',
    async (route) => {
      const invoke = route === 'cherry_cloud.login.start' ? service.startLogin : service.cancelLogin
      invoke.mockRejectedValueOnce(
        new CherryCloudSignInFailureError({ reason: 'browser_open_failed', phase: 'callback' })
      )
      const caught = await cherryCloudHandlers[route](undefined, { senderId: 'w1' }).catch((error: unknown) => error)
      expect(IpcError.from(caught).toJSON()).toEqual({
        code: 'CHERRY_CLOUD_SIGN_IN_FAILED',
        message: 'Cherry Cloud sign-in failed',
        data: { reason: 'browser_open_failed', phase: 'callback' }
      })
    }
  )
})
