import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { failResponse } from './responseError'
import { encodePng } from './samplePng'

export const IMAGE_PATH = '/v1/images/generations'
export const BILLING_DETAIL = 'MP92_BILLING_DETAIL'
/** A provider-private field the UI must never quote. */
export const PRIVATE_PAYLOAD = 'MP92_PRIVATE_RESPONSE_PAYLOAD'
export const KEYS = { invalid: 'mp92-invalid-key', noBalance: 'mp92-no-balance-key', valid: 'mp92-valid-key' } as const
type Credential = keyof typeof KEYS

interface ImageRequest {
  credential: Credential | 'unknown'
  model: unknown
  path: string
  prompt: unknown
  status: number
}

function credentialFor(authorization: string | undefined): Credential | 'unknown' {
  return (
    (Object.keys(KEYS) as Credential[]).find((credential) => authorization === `Bearer ${KEYS[credential]}`) ??
    'unknown'
  )
}

export async function startPaintingProviderErrorsServer() {
  const image = encodePng(1024, 1024, [224, 128, 48]).toString('base64')
  const requests: ImageRequest[] = []
  const respond = (credential: Credential | 'unknown'): { status: number; payload: object } => {
    switch (credential) {
      case 'invalid':
        // Providers echo the rejected key in this message; the UI must not repeat it.
        return {
          status: 401,
          payload: {
            error: {
              message: `Incorrect API key provided: ${KEYS.invalid}. Check the provider console.`,
              type: 'invalid_request_error',
              code: 'invalid_api_key'
            },
            debug: PRIVATE_PAYLOAD
          }
        }
      case 'noBalance':
        return {
          status: 403,
          payload: {
            error: {
              message: `Insufficient balance: ${BILLING_DETAIL}`,
              type: 'insufficient_quota',
              code: 'insufficient_quota'
            },
            debug: PRIVATE_PAYLOAD
          }
        }
      case 'valid':
        return { status: 200, payload: { images: [{ b64_json: image }] } }
      default:
        return { status: 401, payload: { error: { message: 'Unexpected MP92 credential' } } }
    }
  }
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>
      const credential = credentialFor(req.headers.authorization)
      const unexpected = { status: 404, payload: { error: { message: 'Unexpected MP92 endpoint' } } }
      const { status, payload } = req.url === IMAGE_PATH ? respond(credential) : unexpected
      requests.push({ path: req.url ?? '', credential, status, model: body.model, prompt: body.prompt })
      res.setHeader('Content-Type', 'application/json')
      res.writeHead(status).end(JSON.stringify(payload))
    })().catch(() => failResponse(res))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
  }
}
