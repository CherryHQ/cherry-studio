import crypto from 'crypto'

import { application } from '@application'
import { INTERNAL_GATEWAY_FORBIDDEN_ERROR } from '@shared/utils/apiGateway'

/** Timing-safe string comparison. */
export const isValidToken = (token: string, apiKey: string): boolean => {
  const tokenBuf = Buffer.from(token, 'utf8')
  const keyBuf = Buffer.from(apiKey, 'utf8')
  if (tokenBuf.length !== keyBuf.length) {
    return false
  }
  return crypto.timingSafeEqual(tokenBuf, keyBuf)
}

export type InternalGatewayRefusalReason =
  | 'invalid_internal_credential'
  | 'scope_method_mismatch'
  | 'scope_path_mismatch'
  | 'scope_model_mismatch'

export type AuthFailure = {
  status: 401 | 403
  error: string
  reason?: InternalGatewayRefusalReason
  expectedModel?: string
  presentedModel?: string
}

/** Which listener served the request: the user-facing gateway or the loopback one for Cherry consumers. */
export type GatewaySurface = 'public' | 'internal'

/**
 * Validate the credentials presented to the protected API routes. Three dialects
 * are accepted: the Anthropic `x-api-key` header (takes priority), the OpenAI
 * `Authorization: Bearer <token>` (extracted by the `@elysia/bearer` plugin in
 * `app.ts` and passed here as `bearerToken`), and the Gemini `x-goog-api-key`
 * header / `?key=` query param (passed here as `googleApiKey`). All are compared
 * timing-safely against `feature.api_gateway.api_key` on the public surface. The internal surface
 * accepts only an in-memory internal key from the request headers, the source admission reads.
 *
 * Returns an `AuthFailure` to short-circuit the request, or `undefined` to allow it.
 */
export const authorizeApiRequest = (
  xApiKey: string | undefined,
  bearerToken: string | undefined,
  googleApiKey?: string,
  requestHeaders: Headers = new Headers(),
  surface: GatewaySurface = 'public'
): AuthFailure | undefined => {
  const token = xApiKey?.trim() || bearerToken?.trim() || googleApiKey?.trim()

  if (!token) {
    return { status: 401, error: 'Unauthorized: missing credentials' }
  }

  if (surface === 'internal') {
    return application.get('ApiGatewayService').isInternalRequest(requestHeaders)
      ? undefined
      : { status: 403, error: INTERNAL_GATEWAY_FORBIDDEN_ERROR, reason: 'invalid_internal_credential' }
  }
  const apiKey = application.get('PreferenceService').get('feature.api_gateway.api_key')
  return apiKey && isValidToken(token, apiKey) ? undefined : { status: 403, error: 'Forbidden' }
}

/** A scoped internal credential may only call its own path with its own model. */
export const authorizeCredentialScope = (
  request: Request,
  body: unknown,
  surface: GatewaySurface
): AuthFailure | undefined => {
  if (surface !== 'internal') return undefined
  const scope = application.get('ApiGatewayService').getCredentialScope(request.headers)
  if (!scope) return undefined
  if (request.method !== 'POST') {
    return { status: 403, error: INTERNAL_GATEWAY_FORBIDDEN_ERROR, reason: 'scope_method_mismatch' }
  }
  if (!scope.paths.includes(new URL(request.url).pathname)) {
    return { status: 403, error: INTERNAL_GATEWAY_FORBIDDEN_ERROR, reason: 'scope_path_mismatch' }
  }
  const model = body && typeof body === 'object' && 'model' in body ? body.model : undefined
  if (model !== scope.model) {
    return {
      status: 403,
      error: INTERNAL_GATEWAY_FORBIDDEN_ERROR,
      reason: 'scope_model_mismatch',
      expectedModel: scope.model,
      presentedModel: typeof model === 'string' ? model : undefined
    }
  }
  return undefined
}
