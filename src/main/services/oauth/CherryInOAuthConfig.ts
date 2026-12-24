import * as z from 'zod'

import { CHERRYIN_ALLOWED_HOSTS } from '@shared/utils/cherryin'

export const CHERRYIN_CONFIG = {
  CLIENT_ID: '2a348c87-bae1-4756-a62f-b2e97200fd6d',
  ALLOWED_HOSTS: CHERRYIN_ALLOWED_HOSTS,
  REDIRECT_URI: 'http://127.0.0.1:29873/oauth/callback',
  CALLBACK_PORT: 29873,
  CALLBACK_PATH: '/oauth/callback',
  SCOPES: 'openid profile email offline_access balance:read usage:read tokens:read tokens:write'
} as const

export class CherryInOAuthServiceError extends Error {
  constructor(
    message: string,
    public readonly cause?: unknown,
    public readonly code?: string
  ) {
    super(message)
    this.name = 'CherryInOAuthServiceError'
  }
}

export function validateCherryInApiHost(apiHost: string): void {
  if (!(CHERRYIN_CONFIG.ALLOWED_HOSTS as readonly string[]).includes(apiHost)) {
    throw new CherryInOAuthServiceError(`Unauthorized API host: ${apiHost}`)
  }
}

const ApiKeyItemSchema = z
  .union([z.string(), z.object({ key: z.string() }), z.object({ token: z.string() })])
  .transform((item): string => {
    if (typeof item === 'string') return item
    if ('key' in item) return item.key
    return item.token
  })

export const ApiKeysResponseSchema = z
  .union([
    z.array(ApiKeyItemSchema),
    z.object({ success: z.literal(true).optional(), data: z.array(ApiKeyItemSchema) })
  ])
  .transform((data): string[] => (Array.isArray(data) ? data : data.data))
