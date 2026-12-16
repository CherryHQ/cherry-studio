import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { BaseService, Emitter } from '@main/core/lifecycle'
import type { CherryCloudStatus } from '@shared/ipc/schemas/cherryCloud'

import { OfficialRelayAccessService } from '../OfficialRelayAccessService'
import type { OfficialRelayRoute } from '../relayAdmission'

const cnOrigin = 'https://cherry-studio-relay.cherryai.com.cn'
const globalOrigin = 'https://cherry-studio-relay.cherryai.com'
const reply = (audience: string, grant: string, expiresAt = Date.now() + 60_000) =>
  Response.json({
    grant_type: 'cherry-relay-grant/v1',
    grant,
    audience,
    expires_at: new Date(expiresAt).toISOString()
  })

const fetchGrant = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
let service: OfficialRelayAccessService
let events: Emitter<CherryCloudStatus>
let route: OfficialRelayRoute | null
let status: CherryCloudStatus
let cloudOrigin: string

beforeEach(async () => {
  BaseService.resetInstances()
  status = { phase: 'signed-in', accountId: 'account-cn', displayName: null, scopeId: 'cn', revision: 1 }
  cloudOrigin = 'https://cloud.cherryai.com.cn'
  route = null
  events = new Emitter<CherryCloudStatus>()
  fetchGrant.mockReset()
  MockApplicationUtils.setService('CherryCloudService', {
    getStatus: async () => status,
    getApiOrigin: () => cloudOrigin,
    isCurrentScope: (scopeId: string) => scopeId === status.scopeId,
    onStatusChanged: events.event,
    authenticatedFetch: fetchGrant
  })
  MockApplicationUtils.setService('RemoteAccessService', {
    setOfficialRelayRoute: (next: OfficialRelayRoute | null) => {
      route = next
    }
  })
  service = new OfficialRelayAccessService()
  await service._doInit()
})

afterEach(async () => {
  await service._doStop()
  events.dispose()
  MockApplicationUtils.resetServices()
  vi.restoreAllMocks()
})

it('shares the current grant and only refreshes the next handshake near expiry', async () => {
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  fetchGrant.mockResolvedValueOnce(reply(cnOrigin, 'initial.signature'))
  const signal = new AbortController().signal
  expect(route?.origin).toBe(cnOrigin)
  await expect(Promise.all([route!.getAccessGrant(signal), route!.getAccessGrant(signal)])).resolves.toEqual([
    'initial.signature',
    'initial.signature'
  ])
  expect(fetchGrant.mock.calls).toHaveLength(1)
  const [url, init] = fetchGrant.mock.calls[0]
  expect(url).toBe('https://cloud.cherryai.com.cn/api/v1/relay/grants')
  expect(init.method).toBe('POST')
  expect(init.body).toBeUndefined()

  clock.mockReturnValue(now + 50_000)
  fetchGrant.mockResolvedValueOnce(reply(cnOrigin, 'renewed.signature'))
  await expect(route!.getAccessGrant(signal)).resolves.toBe('renewed.signature')
})

it('discards an in-flight grant on account replacement and refuses the wrong audience', async () => {
  const oldRoute = route!
  const oldResponse = Promise.withResolvers<Response>()
  fetchGrant.mockReturnValueOnce(oldResponse.promise)
  const signal = new AbortController().signal
  const request = oldRoute.getAccessGrant(signal)
  const cancelled = expect(request).rejects.toHaveProperty('name', 'AbortError')

  cloudOrigin = 'https://cloud.cherryai.com'
  status = { ...status, scopeId: 'global', accountId: 'account-global', revision: 2 }
  events.fire(status)
  await cancelled
  oldResponse.resolve(reply(cnOrigin, 'old.signature'))
  expect(fetchGrant.mock.calls[0][1].signal?.aborted).toBe(true)

  expect(route?.origin).toBe(globalOrigin)
  fetchGrant.mockResolvedValueOnce(reply(cnOrigin, 'wrong.signature'))
  await expect(route!.getAccessGrant(signal)).rejects.toMatchObject({ status: 'unavailable' })
  fetchGrant.mockResolvedValueOnce(reply(globalOrigin, 'correct.signature'))
  await expect(route!.getAccessGrant(signal)).resolves.toBe('correct.signature')
})

it('surfaces an inactive entitlement without asking Cloud again during the handshake', async () => {
  fetchGrant.mockResolvedValueOnce(
    new Response(null, { status: 403, headers: { 'Cherry-Error-Code': 'ENTITLEMENT_INACTIVE' } })
  )
  await expect(route!.getAccessGrant(new AbortController().signal)).rejects.toMatchObject({
    status: 'entitlement_required'
  })
  expect(fetchGrant.mock.calls).toHaveLength(1)
})
