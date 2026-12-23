import { act, renderHook } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { expect, it, vi } from 'vitest'

import { useWindowRuntime } from '../useWindowRuntime'

const { request, listeners } = vi.hoisted(() => ({
  request: vi.fn(async () => ({ disabledSkills: [], servers: {} })),
  listeners: new Map<string, (payload: { pluginId?: string }) => void>()
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request },
  useIpcOn: (event: string, listener: (payload: { pluginId?: string }) => void) => listeners.set(event, listener)
}))

it('refreshes only visited plugin access entries in the window, including shared tool changes', async () => {
  window.root = document.createElement('div')
  const cache = new Map([
    ['plugin.access.get:builtin.files', { data: {} }],
    ['plugin.access.get:builtin.knowledge', { data: {} }],
    ['plugin.catalog', { data: [] }]
  ])
  renderHook(() => useWindowRuntime(), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(SWRConfig, { value: { provider: () => cache } }, children)
  })
  const emit = (pluginId?: string) =>
    act(async () => {
      listeners.get('plugin.access_changed')?.({ pluginId })
    })
  request.mockClear()
  await emit('builtin.browser')
  expect(request).not.toHaveBeenCalled()
  await emit('builtin.files')
  expect(request.mock.calls).toEqual([['plugin.access.get', { pluginId: 'builtin.files' }]])
  expect(cache.get('plugin.access.get:builtin.files')?.data).toEqual({ disabledSkills: [], servers: {} })

  request.mockClear()
  await emit()
  expect(request).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenCalledWith('plugin.access.get', { pluginId: 'builtin.files' })
  expect(request).toHaveBeenCalledWith('plugin.access.get', { pluginId: 'builtin.knowledge' })
})
