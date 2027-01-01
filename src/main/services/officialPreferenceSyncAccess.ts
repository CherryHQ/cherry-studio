import * as z from 'zod'

import { type OfficialSyncTarget, officialSyncTargetSchema } from '@shared/data/preference/officialSyncSchemas'

import type { CherryCloudService } from './cherryCloud/CherryCloudService'

type SignedCloud = Pick<CherryCloudService, 'authenticatedFetch' | 'getApiOrigin' | 'isCurrentScope'>
const enrollmentBinding = z.object({
  audience: z.string(),
  account_id: z.uuid(),
  space_id: z.uuid(),
  device_id: z.uuid()
})

export async function requestOfficialSyncEnrollment(
  cloud: SignedCloud,
  route: 'spaces' | 'pairings' | 'pairings/redeem',
  body: { space_id: string; request_id?: string; target_device_id?: string; expires_at?: string },
  expected: Pick<OfficialSyncTarget, 'accountId' | 'deviceId'> & { origin?: string },
  scopeId: string,
  scope: AbortSignal
): Promise<OfficialSyncTarget> {
  const signal = AbortSignal.any([scope, AbortSignal.timeout(5000)])
  const check = () => {
    signal.throwIfAborted()
    if (!cloud.isCurrentScope(scopeId)) throw new Error('Preference sync enrollment scope changed')
  }
  check()
  const response = await cloud.authenticatedFetch(new URL('/api/v1/sync/' + route, cloud.getApiOrigin()).href, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    redirect: 'error',
    body: JSON.stringify(body),
    signal
  })
  check()
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('Preference sync official enrollment is unavailable')
  }
  const { audience, account_id, device_id, space_id } = enrollmentBinding.parse(await response.json())
  check()
  const target = officialSyncTargetSchema.parse({
    mode: 'official',
    origin: audience,
    accountId: account_id,
    deviceId: device_id,
    spaceId: space_id
  })
  if (
    target.accountId !== expected.accountId ||
    target.deviceId !== expected.deviceId ||
    target.spaceId !== body.space_id ||
    (expected.origin && target.origin !== expected.origin)
  ) {
    throw new Error('Preference sync enrollment destination changed')
  }
  return target
}

const grantSchema = z.object({
  grant: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  audience: z.string(),
  space_id: z.uuid(),
  device_id: z.uuid(),
  expires_at: z.iso.datetime()
})
const expiryMarginMs = 10_000
const deniedRetryMs = 15_000

export function createOfficialPreferenceSyncAccess(
  cloud: SignedCloud,
  target: { url: string; space: string; device: string },
  scopeId: string,
  scope: AbortSignal
) {
  const endpoint = new URL('/api/v1/sync/grants', cloud.getApiOrigin()).href
  let cached: { token: string; expiresAt: number } | undefined
  let pending: Promise<string> | undefined
  let retryAt = 0
  const unavailable = () => new Error('Preference sync official access is unavailable')
  const checkScope = () => {
    scope.throwIfAborted()
    if (!cloud.isCurrentScope(scopeId)) throw unavailable()
  }
  scope.addEventListener('abort', () => (cached = undefined), { once: true })

  const issue = async () => {
    checkScope()
    const signal = AbortSignal.any([scope, AbortSignal.timeout(5000)])
    const response = await cloud.authenticatedFetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ space_id: target.space }),
      signal
    })
    checkScope()
    if (!response.ok) {
      await response.body?.cancel()
      retryAt = Date.now() + deniedRetryMs
      throw unavailable()
    }
    const parsed = grantSchema.safeParse(await response.json())
    signal.throwIfAborted()
    checkScope()
    if (
      !parsed.success ||
      parsed.data.audience !== target.url ||
      parsed.data.space_id !== target.space ||
      parsed.data.device_id !== target.device
    ) {
      retryAt = Date.now() + deniedRetryMs
      throw unavailable()
    }
    const expiresAt = Date.parse(parsed.data.expires_at)
    if (expiresAt <= Date.now()) throw unavailable()
    cached = { token: parsed.data.grant, expiresAt }
    return cached.token
  }

  return {
    async get(signal: AbortSignal): Promise<string> {
      checkScope()
      signal.throwIfAborted()
      if (cached && cached.expiresAt > Date.now() + expiryMarginMs) return cached.token
      if (retryAt > Date.now()) throw unavailable()
      const request = (pending ??= issue().finally(() => {
        pending = undefined
      }))
      const token = await request
      signal.throwIfAborted()
      checkScope()
      return token
    },
    invalidate(token: string) {
      if (cached?.token === token) cached = undefined
    }
  }
}
