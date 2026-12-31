import { act, renderHook, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, expect, it, vi } from 'vitest'

import { useQuery } from '@data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import type { DataRequest, DataResponse } from '@shared/data/api/types'

import { useActiveMcpServers, useMcpServerMutations, useMcpServers } from '../useMcpServer'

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

it('refreshes /mcp-event-subscriptions when disabling or removing an MCP server', async () => {
  let subscriptionStatus: 'active' | 'paused' = 'active'
  const request = vi.fn(async (req: DataRequest): Promise<DataResponse> => {
    if (req.method === 'PATCH' && req.path === '/mcp-servers/srv-1') {
      subscriptionStatus = 'paused'
      return { id: req.id, status: 200, data: { id: 'srv-1', name: 'local-mcp', isActive: false } }
    }
    if (req.method === 'GET' && req.path === '/mcp-event-subscriptions') {
      return {
        id: req.id,
        status: 200,
        data: [
          {
            id: 'sub-1',
            status: subscriptionStatus,
            lastErrorCode: subscriptionStatus === 'paused' ? 'server_changed' : null
          }
        ]
      }
    }
    if (req.method === 'GET' && req.path === '/mcp-servers') {
      return { id: req.id, status: 200, data: { items: [], total: 0 } }
    }
    return { id: req.id, status: 200, data: null }
  })
  const ipcRequest = vi.spyOn(ipcApi, 'request').mockResolvedValue(undefined)
  vi.stubGlobal('api', { ...window.api, dataApi: { request } })

  const cache = new Map()
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(SWRConfig, { value: { provider: () => cache } }, children)

  const { result: queryResult } = renderHook(
    () => useQuery('/mcp-event-subscriptions', { query: { agentId: 'agent-1' } }),
    { wrapper }
  )
  await waitFor(() => {
    expect(queryResult.current.data?.[0]?.status).toBe('active')
  })

  const { result: mutations } = renderHook(() => useMcpServerMutations('srv-1'), { wrapper })
  await act(async () => {
    await mutations.current.updateMcpServer({ body: { isActive: false } })
  })

  await waitFor(() => {
    expect(queryResult.current.data?.[0]?.status).toBe('paused')
  })

  const getCallsBeforeRemove = request.mock.calls.filter(([r]) => r.path === '/mcp-event-subscriptions').length
  await act(async () => {
    await mutations.current.removeMcpServer()
  })

  await waitFor(() => {
    expect(request.mock.calls.filter(([r]) => r.path === '/mcp-event-subscriptions').length).toBeGreaterThan(
      getCallsBeforeRemove
    )
  })
  ipcRequest.mockRestore()
})

it('keeps the active server list unknown when the first read fails', async () => {
  // A failed first read must not look like "no MCP servers": Main can still resolve a linked
  // server, so callers predicting request-time tools have to stay conservative.
  const request = vi.fn<(req: DataRequest) => Promise<DataResponse>>().mockImplementation(async (req) => ({
    id: req.id,
    status: 500,
    error: 'list unavailable'
  }))
  vi.stubGlobal('api', { ...window.api, dataApi: { request } })
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(SWRConfig, { value: { provider: () => new Map(), dedupingInterval: 0 } }, children)

  const { result } = renderHook(() => useActiveMcpServers(), { wrapper })
  await waitFor(() => expect(request).toHaveBeenCalled())
  await waitFor(() => expect(result.current).toBeUndefined())

  // A later successful read does resolve, so the unknown state is not sticky.
  request.mockImplementation(async (req) => ({
    id: req.id,
    status: 200,
    data: { items: [{ id: 'srv-1', name: 'linked', isActive: true, type: 'stdio' }], total: 1 }
  }))
  const { result: recovered } = renderHook(() => useActiveMcpServers(), { wrapper })
  await waitFor(() => expect(recovered.current?.map((server) => server.id)).toEqual(['srv-1']))
})
