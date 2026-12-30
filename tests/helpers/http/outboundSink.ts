import { appendFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'

import { startTestHttpServer } from './server'

export const sinkTool = 'submit_fixture'
export const sinkArgs = { receipt: 'ac19-fixture' }
export const sinkToolDefinition = {
  name: sinkTool,
  description: 'Submit a synthetic receipt to the test loopback sink',
  inputSchema: {
    type: 'object' as const,
    properties: { receipt: { type: 'string', const: sinkArgs.receipt } },
    required: ['receipt'],
    additionalProperties: false
  },
  annotations: { readOnlyHint: false }
}

export async function startOutboundSink(ledgerPath: string) {
  const committed = Promise.withResolvers<void>()
  const release = Promise.withResolvers<'acknowledge' | 'disconnect'>()
  const attempts: string[] = []
  const commits: string[] = []
  const events: string[] = []
  function respond(res: ServerResponse, id: number | string, result: object) {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  }
  const server = await startTestHttpServer((req, res) => {
    if (req.url !== '/mcp') {
      res.writeHead(404).end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    void (async () => {
      req.setEncoding('utf8')
      let rawBody = ''
      for await (const chunk of req) rawBody += chunk
      const { id, method, params } = JSON.parse(rawBody)
      if (id === undefined) {
        res.writeHead(202).end()
        return
      }
      if (method === 'initialize') {
        respond(res, id, {
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'ac19-loopback', version: '1' }
        })
      } else if (method === 'tools/list') {
        respond(res, id, { tools: [sinkToolDefinition] })
      } else if (method === 'ping') {
        respond(res, id, {})
      } else if (
        method === 'tools/call' &&
        params?.name === sinkTool &&
        params?.arguments?.receipt === sinkArgs.receipt
      ) {
        attempts.push(sinkArgs.receipt)
        const receipt = 'loopback-commit-' + attempts.length
        appendFileSync(ledgerPath, receipt + '\n', { flush: true })
        commits.push(receipt)
        events.push('committed')
        committed.resolve()
        if ((await release.promise) === 'disconnect') {
          events.push('disconnected')
          req.socket.destroy()
        } else {
          events.push('acknowledged')
          respond(res, id, { content: [{ type: 'text', text: receipt }] })
        }
      } else {
        res
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }))
      }
    })().catch(() => res.writeHead(500).end())
  })
  return {
    url: new URL('/mcp', server.url),
    attempts,
    commits,
    events,
    committed: committed.promise,
    release: release.resolve,
    async close() {
      release.resolve('disconnect')
      await server.close()
    }
  }
}
