import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { encodePng } from './samplePng'

export const IMAGE_EDIT_ASPECT_RATIO_DATA_SOURCE =
  'Loopback mock of the xAI image edits/generations wire format that answers each request with an image of the requested aspect ratio; real Electron UI, IPC, provider registry and persisted data. Does not validate external edit or generation quality.'

export interface ImageEditRequest {
  endpoint: string
  body: Record<string, unknown>
}

const RESULT_SIZES: Record<string, readonly [number, number]> = {
  '3:4': [768, 1024],
  '16:9': [1280, 720]
}

/** Serves `/images/edits` and `/images/generations` under any base path; other paths get a 404 and are journaled. */
export async function startImageEditAspectRatioServer() {
  const requests: ImageEditRequest[] = []
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>
      const endpoint = /\/images\/(edits|generations)$/.exec(request.url ?? '')?.[1]
      requests.push({ endpoint: endpoint ?? `${request.method ?? 'GET'} ${request.url ?? ''}`, body })
      response.setHeader('Content-Type', 'application/json')
      if (request.method !== 'POST' || !endpoint) {
        response.writeHead(404).end(JSON.stringify({ error: { message: 'Unexpected MP-89 endpoint' } }))
        return
      }
      const [width, height] = RESULT_SIZES[String(body.aspect_ratio)] ?? [1024, 1024]
      const image = encodePng(width, height, endpoint === 'edits' ? [24, 18, 64] : [224, 128, 48])
      response.end(JSON.stringify({ data: [{ b64_json: image.toString('base64') }] }))
    })().catch((error: unknown) => {
      response.writeHead(500).end(JSON.stringify({ error: { message: String(error) } }))
    })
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
