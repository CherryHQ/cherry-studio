import { Elysia } from 'elysia'

import { application } from '@application'
import type { InternalMcpGatewayRegistry } from '@main/ai/mcp/gateway/InternalMcpGatewayRegistry'

/**
 * Internal-only Session MCP Gateway routes mounted strictly when `surface === 'internal'`.
 * Rejects unscoped internal keys, model-scoped credentials, and mismatched `leaseId` tokens.
 */
export function createInternalMcpGatewayRoutes(registry: InternalMcpGatewayRegistry) {
  const verifyScope = (request: Request, leaseId: string): Response | undefined => {
    const scope = application.get('ApiGatewayService').getCredentialScope(request.headers)
    if (!scope || scope.kind !== 'mcp-session' || scope.leaseId !== leaseId) {
      return Response.json({ error: 'Forbidden' }, { status: 403 })
    }
    return undefined
  }

  const handle = async ({
    params,
    request,
    body
  }: {
    params: { leaseId: string }
    request: Request
    body?: unknown
  }) => {
    const denied = verifyScope(request, params.leaseId)
    if (denied) return denied
    return registry.handleRequest(params.leaseId, request, body)
  }

  return new Elysia({ prefix: '/internal/mcp' })
    .post('/:leaseId', handle, { detail: { hide: true } })
    .get('/:leaseId', handle, { detail: { hide: true } })
    .delete('/:leaseId', handle, { detail: { hide: true } })
}
