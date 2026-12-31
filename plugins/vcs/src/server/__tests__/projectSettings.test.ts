import { describe, expect, it, vi } from 'vitest'

import type { PluginStorageHandle } from '@cherrystudio/plugin-sdk/server'

import {
  readWorkspaceDefaultMode,
  readWorkspaceProjectSettings,
  writeWorkspaceDefaultBase,
  writeWorkspaceDefaultMode
} from '../projectSettings'

function createMemoryStorage(initial?: Map<string, unknown>) {
  const store = initial ?? new Map<string, unknown>()
  const key = (entity: string, entityId: string, namespace: string, name: string) =>
    `${entity}:${entityId}:${namespace}:${name}`

  const get = vi.fn(async <T>(entity: string, entityId: string, namespace: string, name: string) => {
    const k = key(entity, entityId, namespace, name)
    return store.has(k) ? { value: store.get(k) as T } : undefined
  })
  const set = vi.fn(async (entity: string, entityId: string, namespace: string, name: string, value: unknown) => {
    store.set(key(entity, entityId, namespace, name), value)
  })

  return {
    store,
    get,
    set,
    handle: { entity: { get, set } } as unknown as PluginStorageHandle
  }
}

describe('projectSettings storage persistence', () => {
  it('defaults to current mode when no record exists', async () => {
    const { handle } = createMemoryStorage()
    expect(await readWorkspaceProjectSettings(handle, 'ws-1')).toEqual({ mode: 'current' })
    expect(await readWorkspaceDefaultMode(handle, 'ws-1')).toBe('current')
  })

  it('preserves remembered defaultBase across mode toggles and preserves mode across base updates', async () => {
    const { handle } = createMemoryStorage()

    await writeWorkspaceDefaultMode(handle, 'ws-1', 'worktree')
    await writeWorkspaceDefaultBase(handle, 'ws-1', {
      baseRef: 'refs/heads/main',
      fetchRemote: 'origin',
      fetchRef: 'refs/heads/main',
      preferRemote: true
    })
    expect(await readWorkspaceProjectSettings(handle, 'ws-1')).toEqual({
      mode: 'worktree',
      defaultBase: {
        baseRef: 'refs/heads/main',
        fetchRemote: 'origin',
        fetchRef: 'refs/heads/main',
        preferRemote: true
      }
    })

    // Switching back to current checkout must retain defaultBase.
    await writeWorkspaceDefaultMode(handle, 'ws-1', 'current')
    expect(await readWorkspaceProjectSettings(handle, 'ws-1')).toEqual({
      mode: 'current',
      defaultBase: {
        baseRef: 'refs/heads/main',
        fetchRemote: 'origin',
        fetchRef: 'refs/heads/main',
        preferRemote: true
      }
    })

    // Updating base while mode is worktree must retain mode.
    await writeWorkspaceDefaultMode(handle, 'ws-1', 'worktree')
    await writeWorkspaceDefaultBase(handle, 'ws-1', { baseRef: 'refs/heads/release', preferRemote: false })
    expect(await readWorkspaceProjectSettings(handle, 'ws-1')).toEqual({
      mode: 'worktree',
      defaultBase: { baseRef: 'refs/heads/release', preferRemote: false }
    })
  })

  it('propagates read failures during writes instead of erasing the sibling field', async () => {
    const { handle, get, set } = createMemoryStorage()
    await writeWorkspaceDefaultMode(handle, 'ws-1', 'worktree')
    await writeWorkspaceDefaultBase(handle, 'ws-1', {
      baseRef: 'refs/heads/release',
      preferRemote: false
    })
    set.mockClear()

    get.mockRejectedValueOnce(new Error('sqlite busy'))
    await expect(writeWorkspaceDefaultMode(handle, 'ws-1', 'current')).rejects.toThrow('sqlite busy')
    expect(set).not.toHaveBeenCalled()

    get.mockRejectedValueOnce(new Error('sqlite busy'))
    await expect(writeWorkspaceDefaultBase(handle, 'ws-1', { baseRef: 'refs/heads/main' })).rejects.toThrow(
      'sqlite busy'
    )
    expect(set).not.toHaveBeenCalled()

    // Existing record remains completely intact after both failed updates.
    expect(await readWorkspaceProjectSettings(handle, 'ws-1')).toEqual({
      mode: 'worktree',
      defaultBase: { baseRef: 'refs/heads/release', preferRemote: false }
    })
  })
})
