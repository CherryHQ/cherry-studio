export interface AtomOptions<T> {
  readonly persist?: 'memory' | 'plugin' | 'workspace' | 'storage'
  readonly workspaceId?: string
  readonly version?: number
  readonly migrate?: (value: unknown, previousVersion: number) => T
}

export interface AtomStorage {
  read(pluginId: string, key: string, durable: boolean): Promise<unknown>
  write(pluginId: string, key: string, durable: boolean, value: unknown): Promise<void>
}

export interface PluginAtom<T> {
  get(): Promise<T>
  set(value: T): Promise<void>
  subscribe(listener: () => void): () => void
}

/** A fresh factory per activation keeps memory values and listeners out of other plugins and generations. */
export function createAtomFactory(pluginId: string, isDisposed: () => boolean, storage?: AtomStorage) {
  const memory = new Map<string, unknown>()
  const subscriptions = new Map<string, Set<() => void>>()
  const check = () => {
    if (isDisposed()) throw new Error('Plugin disabled')
  }
  return function atom<T>(key: string, initial: T, options: AtomOptions<T> = {}): PluginAtom<T> {
    const { persist = 'memory', workspaceId, version = 1, migrate } = options
    if (
      !key ||
      key.length > 128 ||
      !Number.isSafeInteger(version) ||
      version < 1 ||
      (persist === 'workspace' && !workspaceId)
    )
      throw new Error('Invalid atom scope or version')
    const name = JSON.stringify([persist, persist === 'workspace' ? workspaceId : null, key])
    const durable = persist === 'storage'
    if (persist !== 'memory' && !storage) throw new Error('Atom storage unavailable')
    const listeners = subscriptions.get(name) ?? new Set<() => void>()
    subscriptions.set(name, listeners)
    return {
      async get() {
        check()
        const record = persist === 'memory' ? memory.get(name) : await storage?.read(pluginId, name, durable)
        check()
        if (
          !record ||
          typeof record !== 'object' ||
          !('version' in record) ||
          typeof record.version !== 'number' ||
          !('value' in record)
        )
          return initial
        if (record.version === version) return record.value as T
        return migrate ? migrate(record.value, record.version) : initial
      },
      async set(value) {
        check()
        const record = { value, version }
        if (persist === 'memory') memory.set(name, record)
        else await storage?.write(pluginId, name, durable, record)
        if (!isDisposed()) for (const listener of listeners) listener()
      },
      subscribe(listener) {
        check()
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }
    }
  }
}
