import { expect, it, vi } from 'vitest'

import type { RequestContext } from '@shared/data/api/types'

import { MiddlewareEngine } from '../MiddlewareEngine'
const debug = vi.hoisted(() => vi.fn())
vi.mock('@logger', () => ({ loggerService: { withContext: () => ({ debug }) } }))
it.each(['/mcp-servers', '/providers/import', '/agent-channels'])('logs metadata alone for %s writes', async (path) => {
  debug.mockClear()
  const body = {
    baseUrl: 'https://example.test?key=fixture-url',
    headers: { 'X-Custom': 'fixture-header' },
    args: ['--token', 'fixture-token']
  }
  await new MiddlewareEngine().executeMiddlewares({
    request: { id: 'req', method: 'POST', path, body },
    response: { status: 200 }
  } as RequestContext)
  expect(debug).toHaveBeenCalledWith('Incoming request: POST ' + path, { id: 'req' })
  expect(JSON.stringify(debug.mock.calls)).not.toContain('fixture-')
})
