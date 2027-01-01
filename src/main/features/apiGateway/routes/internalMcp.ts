import { isJsonContentType } from '@modelcontextprotocol/server'
import { Elysia } from 'elysia'

import { application } from '@application'
import type { InternalMcpGatewayRegistry } from '@main/ai/mcp/gateway/InternalMcpGatewayRegistry'

export const MAX_INTERNAL_MCP_BODY_BYTES = 4 * 1024 * 1024

class PayloadTooLargeError extends Error {
  constructor() {
    super('Payload too large')
    this.name = 'PayloadTooLargeError'
  }
}

async function readBoundedBodyBytes(request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  if (!request.body) return new Uint8Array(new ArrayBuffer(0))
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new PayloadTooLargeError()
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(new ArrayBuffer(totalBytes))
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

/**
 * Internal-only Session MCP Gateway routes mounted strictly when `surface === 'internal'`.
 * Rejects unscoped internal keys, model-scoped credentials, mismatched `leaseId` tokens,
 * and request bodies larger than 4 MiB.
 */
export function createInternalMcpGatewayRoutes(registry: InternalMcpGatewayRegistry) {
  const verifyScope = (request: Request, leaseId: string): Response | undefined => {
    const scope = application.get('ApiGatewayService').getCredentialScope(request.headers)
    if (!scope || scope.kind !== 'mcp-session' || scope.leaseId !== leaseId) {
      return Response.json({ error: 'Forbidden' }, { status: 403 })
    }
    return undefined
  }

  const exceedsDeclaredLimit = (request: Request): boolean => {
    const header = request.headers.get('content-length')
    if (!header) return false
    const parsed = Number(header)
    return Number.isFinite(parsed) && parsed > MAX_INTERNAL_MCP_BODY_BYTES
  }

  const handle = async ({ params, request }: { params: { leaseId: string }; request: Request }) => {
    const denied = verifyScope(request, params.leaseId)
    if (denied) return denied
    if (request.method === 'POST') {
      if (exceedsDeclaredLimit(request)) {
        return Response.json({ error: 'Payload too large' }, { status: 413 })
      }
      let rawBytes: Uint8Array<ArrayBuffer>
      try {
        rawBytes = await readBoundedBodyBytes(request, MAX_INTERNAL_MCP_BODY_BYTES)
      } catch (error) {
        if (error instanceof PayloadTooLargeError) {
          return Response.json({ error: 'Payload too large' }, { status: 413 })
        }
        throw error
      }
      const forwardRequest = new Request(request.url, {
        method: request.method,
        headers: new Headers(request.headers),
        body: rawBytes,
        signal: request.signal
      })
      let parsedBody: unknown
      if (rawBytes.byteLength > 0 && isJsonContentType(request.headers.get('content-type'))) {
        try {
          parsedBody = JSON.parse(new TextDecoder().decode(rawBytes))
        } catch {
          // Leave undefined so the MCP SDK parses forwardRequest and emits spec -32700.
          parsedBody = undefined
        }
      }
      return registry.handleRequest(params.leaseId, forwardRequest, parsedBody)
    }
    return registry.handleRequest(params.leaseId, request, undefined)
  }

  return new Elysia({ prefix: '/internal/mcp' })
    .post('/:leaseId', handle, { parse: 'none', detail: { hide: true } })
    .get('/:leaseId', handle, { detail: { hide: true } })
    .delete('/:leaseId', handle, { parse: 'none', detail: { hide: true } })
}
