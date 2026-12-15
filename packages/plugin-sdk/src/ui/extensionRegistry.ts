import { type Disposable, PluginError, PluginErrorCode, toDisposable } from '../shared'

export interface ExtensionPolicy {
  readonly cardinality?: 'one' | 'many'
  readonly maxPerPlugin?: number
}

export interface ExtensionPoint<T> {
  readonly id: string
  readonly policy: ExtensionPolicy
  readonly __contribution?: T
}

export function defineExtensionPoint<T>(id: string, policy: ExtensionPolicy = {}): ExtensionPoint<T> {
  if (
    !id ||
    (policy.maxPerPlugin !== undefined && (!Number.isSafeInteger(policy.maxPerPlugin) || policy.maxPerPlugin < 1))
  ) {
    throw new Error('Invalid extension point or quota')
  }
  return Object.freeze({ id, policy: Object.freeze({ ...policy }) })
}

export interface RegisteredExtension<T> {
  readonly pluginId: string
  readonly contribution: T
}

interface Entry extends RegisteredExtension<unknown> {
  readonly order: number
  readonly id?: string
}

export class ExtensionRegistry {
  private readonly buckets = new Map<string, { point: ExtensionPoint<unknown>; entries: Entry[] }>()

  constructor(private readonly notify: () => void = () => {}) {}

  register<T>(pluginId: string, point: ExtensionPoint<T>, contribution: T): Disposable {
    const bucket = this.buckets.get(point.id) ?? { point, entries: [] as Entry[] }
    if (bucket.point !== point) throw new Error(`Conflicting extension point "${point.id}"`)
    const { entries } = bucket
    const { cardinality, maxPerPlugin = 64 } = point.policy
    if (
      (cardinality === 'one' && entries.length) ||
      entries.filter((item) => item.pluginId === pluginId).length >= maxPerPlugin
    ) {
      throw new PluginError(PluginErrorCode.QUOTA_EXCEEDED, `Extension quota exceeded for "${point.id}"`)
    }
    const metadata = contribution && typeof contribution === 'object' ? contribution : {}
    const id = 'id' in metadata && typeof metadata.id === 'string' ? metadata.id : undefined
    const order = 'order' in metadata && typeof metadata.order === 'number' ? metadata.order : 100
    if (id && entries.some((item) => item.id === id))
      throw new Error(`Duplicate contribution "${id}" for "${point.id}"`)
    const entry = { pluginId, contribution, id, order }
    entries.push(entry)
    entries.sort((a, b) => a.order - b.order)
    this.buckets.set(point.id, bucket)
    this.notify()
    return toDisposable(() => {
      entries.splice(entries.indexOf(entry), 1)
      if (!entries.length) this.buckets.delete(point.id)
      this.notify()
    })
  }

  get<T>(point: ExtensionPoint<T>): readonly RegisteredExtension<T>[] {
    const bucket = this.buckets.get(point.id)
    return bucket?.point === point ? (bucket.entries.slice() as RegisteredExtension<T>[]) : []
  }
}
