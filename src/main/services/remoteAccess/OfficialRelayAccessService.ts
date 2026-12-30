import * as z from 'zod'

import { application } from '@application'
import { maxAccessGrantBytes } from '@cherrystudio/relay-protocol'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { getAccountEdition } from '@main/services/cherryCloud/cloudOrigin'
import type { CherryCloudStatus } from '@shared/ipc/schemas/cherryCloud'
import { OFFICIAL_RELAY_ORIGINS } from '@shared/utils/officialRelay'

import { type OfficialRelayRoute, RelayAdmissionError } from './relayAdmission'

const logger = loggerService.withContext('OfficialRelayAccessService')
const grantResponse = z.object({
  grant_type: z.literal('cherry-relay-grant/v1'),
  grant: z
    .string()
    .max(maxAccessGrantBytes)
    .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
  audience: z.string(),
  expires_at: z.iso.datetime()
})
const expiryMarginMs = 15_000

@Injectable('OfficialRelayAccessService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['CherryCloudService', 'RemoteAccessService'])
export class OfficialRelayAccessService extends BaseService {
  protected async onInit(): Promise<void> {
    const cloud = application.get('CherryCloudService')
    const remote = application.get('RemoteAccessService')
    let scopeId: string | undefined
    let scope: AbortController | undefined
    let stopped = false

    const updateRoute = (status: CherryCloudStatus) => {
      if (stopped || !cloud.isCurrentScope(status.scopeId) || scopeId === status.scopeId) return
      scopeId = status.scopeId
      scope?.abort()
      const cloudOrigin = cloud.getApiOrigin()
      const edition = getAccountEdition(cloudOrigin)
      if (status.phase !== 'signed-in' || !edition) {
        remote.setOfficialRelayRoute(null, status.phase === 'signed-in' ? 'unavailable' : 'sign_in_required')
        return
      }
      scope = new AbortController()
      remote.setOfficialRelayRoute(this.createRoute(cloudOrigin, OFFICIAL_RELAY_ORIGINS[edition], scope.signal))
    }

    this.registerDisposable(cloud.onStatusChanged(updateRoute))
    this.registerDisposable(() => {
      stopped = true
      scope?.abort()
      remote.setOfficialRelayRoute(null)
    })
    updateRoute(await cloud.getStatus())
  }

  private createRoute(cloudOrigin: string, origin: string, scope: AbortSignal): OfficialRelayRoute {
    let cached: { grant: string; expiresAt: number } | undefined
    let pending: Promise<string> | undefined
    scope.addEventListener(
      'abort',
      () => {
        cached = undefined
      },
      { once: true }
    )

    const issue = async () => {
      const signal = AbortSignal.any([scope, AbortSignal.timeout(5000)])
      const response = await application
        .get('CherryCloudService')
        .authenticatedFetch(new URL('/api/v1/relay/grants', cloudOrigin).href, { method: 'POST', signal })
      signal.throwIfAborted()
      const errorCode = response.headers.get('Cherry-Error-Code')
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        if (response.status === 401) throw new RelayAdmissionError('sign_in_required')
        if (response.status === 403 && errorCode === 'ENTITLEMENT_INACTIVE')
          throw new RelayAdmissionError('entitlement_required')
        if (response.status === 400 || response.status === 403 || response.status === 404)
          throw new RelayAdmissionError('unavailable')
        logger.warn('Relay grant request failed', {
          status: response.status,
          requestId: response.headers.get('X-Request-ID')
        })
        throw new Error('Relay grant request failed')
      }
      const parsed = grantResponse.safeParse(await response.json())
      signal.throwIfAborted()
      if (!parsed.success || parsed.data.audience !== origin) throw new RelayAdmissionError('unavailable')
      const expiresAt = Date.parse(parsed.data.expires_at)
      if (expiresAt <= Date.now()) throw new RelayAdmissionError('unavailable')
      cached = { grant: parsed.data.grant, expiresAt }
      return cached.grant
    }

    return {
      origin,
      async getAccessGrant(signal) {
        const waitSignal = AbortSignal.any([scope, signal])
        waitSignal.throwIfAborted()
        if (cached && cached.expiresAt > Date.now() + expiryMarginMs) return cached.grant
        const request = (pending ??= issue().finally(() => {
          pending = undefined
        }))
        return new Promise((resolve, reject) => {
          const abort = () => reject(waitSignal.reason)
          waitSignal.addEventListener('abort', abort, { once: true })
          void request.then(resolve, reject).finally(() => waitSignal.removeEventListener('abort', abort))
        })
      },
      invalidateAccessGrant(grant) {
        if (cached?.grant === grant) cached = undefined
      }
    }
  }
}
