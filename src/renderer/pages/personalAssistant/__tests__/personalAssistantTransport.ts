import { vi } from 'vitest'

import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { DataApiDataChangeEffect, DataRequest, DataResponse } from '@shared/data/api/types'

export const dataRequest = vi.fn<(request: DataRequest) => Promise<DataResponse>>()
export const commandRequest = vi.fn<(route: string, input?: unknown) => Promise<unknown>>()
const subscribers = new Set<(effects: DataApiDataChangeEffect[]) => void>()

export function installPersonalAssistantTransport() {
  Object.defineProperty(window.api, 'dataApi', {
    configurable: true,
    value: {
      request: dataRequest,
      onDataChanged: (callback: (effects: DataApiDataChangeEffect[]) => void) => {
        subscribers.add(callback)
        return () => subscribers.delete(callback)
      }
    }
  })
  window.api.ipcApi.request = commandRequest
}

export function emitDataChange(...effects: DataApiDataChangeEffect[]) {
  for (const listener of subscribers) listener(effects)
}

export function dataReply(id: string, data: unknown): DataResponse {
  return { id, status: 200, data }
}

export function missingFixture({ id, method, path }: DataRequest): DataResponse {
  const error = DataApiErrorFactory.notFound('Test fixture', `${method} ${path}`)
  return { id, status: 404, error: error.toJSON() }
}

export function dataCalls(method: DataRequest['method']) {
  return dataRequest.mock.calls.map(([request]) => request).filter((request) => request.method === method)
}

export function commandReply(data: unknown) {
  return { ok: true, data }
}
