import type { ServerResponse } from 'node:http'

export function failResponse(res: ServerResponse, body = 'fixture error'): void {
  if (res.headersSent) {
    if (!res.writableEnded && !res.destroyed) res.end()
    return
  }
  res.writeHead(500)
  res.end(body)
}
