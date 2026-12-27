import { isDeepStrictEqual } from 'node:util'

import { createResourcePool } from '@cherrystudio/agent-runtime'

/** Keep launch credentials only while a matching process is live. */
export function desktopRuntimePool<T>() {
  const entries = new Map<object, ReturnType<typeof createResourcePool<T>>>()
  return (scope: object, start: (retire: () => void) => Promise<{ resource: T; close(): Promise<void> }>) => {
    for (const [key, pool] of entries) if (isDeepStrictEqual(key, scope)) return pool.acquire()
    const retire = () => {
      if (entries.get(scope) === pool) entries.delete(scope)
    }
    const pool = createResourcePool<T>('shared', 'shared', {
      shared: async () => {
        try {
          const value = await start(retire)
          return {
            ownership: 'owned',
            resource: value.resource,
            close: () => {
              retire()
              return value.close()
            }
          }
        } catch (error) {
          retire()
          throw error
        }
      }
    })
    entries.set(scope, pool)
    return pool.acquire()
  }
}
