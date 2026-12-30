import { describe, expect, it, vi } from 'vitest'

import { pluginServerFixture } from '../../../../tests/helpers/pluginServer'
import * as server from '../../src/server'

describe('Server query and snapshot contract', () => {
  it('shares an observed read with a one-time caller and leaves snapshots independent', async () => {
    const ctx = pluginServerFixture()
    const key = ['detail', 42]
    const load = vi.fn(async () => 'current')
    const options = { queryKey: key, queryFn: load }
    const observer = new server.QueryObserver(ctx.query, options)
    const stop = observer.subscribe(() => {})
    try {
      expect(await ctx.query.query(options)).toBe('current')
      expect(load).toHaveBeenCalledOnce()
      const entries = ctx.cache.namespace<string>('history')
      expect(entries).not.toHaveProperty('read')
      expect(server).not.toHaveProperty('createPluginCache')
      expect(server).not.toHaveProperty('QueryClient')
      expect(entries.set('item', 'saved')).toBe(true)
      expect(entries.get('item')).toBe('saved')
      entries.clear()
      expect(load).toHaveBeenCalledOnce()
      await ctx.query.invalidateQueries({ queryKey: key, exact: true })
      expect(load).toHaveBeenCalledTimes(2)
      stop()
      await ctx.query.invalidateQueries({ queryKey: key, exact: true })
      expect(load).toHaveBeenCalledTimes(2)
    } finally {
      ctx.dispose()
    }
  })
})
