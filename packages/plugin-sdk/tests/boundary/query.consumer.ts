import {
  defineServerPlugin,
  QueryObserver,
  type QueryClient,
  type ServerPluginContext
} from '@cherrystudio/plugin-sdk/server'

export default defineServerPlugin({
  id: 'cherry.workspace-count',
  async setup(ctx) {
    const options = {
      queryKey: ['workspace-count'],
      queryFn: async () => (await ctx.api.workspace.list()).length
    }
    const history = ctx.cache.namespace<number>('history', { persist: true })
    const previous = history.get('at-startup')
    const stop = new QueryObserver(ctx.query, options).subscribe(({ data }) => {
      if (data !== undefined) ctx.logger.debug('Current workspace count', { count: data })
    })
    ctx.onDispose(stop)
    const count = await ctx.query.query(options)
    ctx.logger.debug('Workspace count at startup', { previous, count })
    history.set('at-startup', count)
  }
})

// Compile-only checks for the public Server boundary.
export function checkTypes(ctx: ServerPluginContext) {
  ctx.query satisfies QueryClient
  const history = ctx.cache.namespace<number>('history')
  history.get('at-startup') satisfies number | undefined
  // @ts-expect-error Raw handles belong to the host.
  ctx.memoryCache.get('entry')
  // @ts-expect-error Persistence is a namespace option.
  ctx.persistCache.get('entry')
  // @ts-expect-error Only a query can run a loader.
  history.read('entry')
  // @ts-expect-error The stored snapshot is typed.
  history.set('entry', 'main')
}
