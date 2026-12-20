import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import type { DataRequest, DataResponse } from '@shared/data/api/types'

import { useMcpServers } from '../useMcpServer'

vi.unmock('@data/DataApiService')
vi.unmock('@data/hooks/useDataApi')

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('reuses the submission key on a timed-out import retry and renews it on the next submission', async () => {
  vi.useFakeTimers()
  const servers = [{ name: 'demo', command: 'npx' }]
  const data = [{ ...servers[0], id: 'created' }]
  const request = vi
    .fn<(req: DataRequest) => Promise<DataResponse>>()
    .mockImplementationOnce(
      (req) => new Promise((resolve) => setTimeout(() => resolve({ id: req.id, status: 200, data }), 3500))
    )
    .mockImplementation(async (req) => ({ id: req.id, status: 200, data }))
  vi.stubGlobal('api', { ...window.api, dataApi: { request } })
  const { result } = renderHook(() => useMcpServers(undefined, { enabled: false }))
  await act(async () => {
    const submitted = result.current.importMcpServers(servers)
    await vi.advanceTimersByTimeAsync(4000)
    await expect(submitted).resolves.toEqual(data)
  })
  await act(async () => {
    await result.current.importMcpServers(servers)
  })
  expect(request).toHaveBeenCalledTimes(3)
  const [[first], [retry], [next]] = request.mock.calls
  expect(first).toMatchObject({
    method: 'POST',
    path: '/mcp-servers/import',
    body: { servers, idempotencyKey: expect.any(String) }
  })
  expect(retry.id).not.toBe(first.id)
  expect(retry.body).toEqual(first.body)
  expect(next.body.idempotencyKey).toEqual(expect.any(String))
  expect(next.body.idempotencyKey).not.toBe(first.body.idempotencyKey)
})
