import { afterEach, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'

import { WorkspaceEnvironmentCatalogService } from '../WorkspaceEnvironmentCatalogService'

afterEach(() => {
  vi.restoreAllMocks()
})

it('keeps environment controls mounted while an open menu revalidates its catalog', async () => {
  const catalog = new WorkspaceEnvironmentCatalogService()
  const response = Promise.withResolvers<[]>()
  vi.spyOn(ipcApi, 'on').mockReturnValue(() => {})
  const request = vi
    .spyOn(ipcApi, 'request')
    .mockImplementation(async (route) =>
      route.endsWith('list_provisioners')
        ? [{ pluginId: 'example', provisionerId: 'copy', labelKey: 'copy' }]
        : { workspacePath: '/project', environments: [] }
    )
  const dispose = catalog.subscribe('workspace', vi.fn())
  await vi.waitFor(() => expect(catalog.getSnapshot('workspace').loading).toBe(false))
  const snapshot = catalog.getSnapshot('workspace')
  request.mockImplementationOnce(() => response.promise)
  catalog.refresh('workspace')
  expect(catalog.getSnapshot('workspace')).toEqual({ ...snapshot, loading: true })
  response.resolve([])
  await vi.waitFor(() => expect(catalog.getSnapshot('workspace').provisioners).toHaveLength(0))
  dispose()
})

it('shares probes, refreshes active workspaces on plugin changes and ignores a late response from an older generation', async () => {
  const catalog = new WorkspaceEnvironmentCatalogService()
  const stale = Promise.withResolvers<[]>()
  let changed: () => void = () => {}
  const release = vi.fn()
  vi.spyOn(ipcApi, 'on').mockImplementation((name, handler) => {
    if (name === 'plugin.state_changed') changed = () => handler({})
    return release
  })
  const request = vi
    .spyOn(ipcApi, 'request')
    .mockImplementationOnce(() => stale.promise)
    .mockImplementation(async (route) =>
      route === 'agent.workspace.environment.list_provisioners'
        ? [{ pluginId: 'example', provisionerId: 'copy', labelKey: 'copy' }]
        : { workspacePath: '/project', environments: [] }
    )
  const first = catalog.subscribe('a', vi.fn())
  const last = catalog.subscribe('a', vi.fn())
  expect(request).toHaveBeenCalledTimes(2)
  first()
  changed()
  await vi.waitFor(() => expect(catalog.getSnapshot('a').provisioners).toHaveLength(1))
  stale.resolve([])
  await stale.promise
  await Promise.resolve()
  expect(catalog.getSnapshot('a').provisioners).toHaveLength(1)
  last()
  expect(release).toHaveBeenCalledTimes(2)
  expect(catalog.getSnapshot('a').workspaceId).toBeNull()
})
