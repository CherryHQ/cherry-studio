export type ResourcePlacement = 'isolated' | 'shared' | 'in-process'
export type PlacementRequest = 'auto' | ResourcePlacement

export type RuntimeResource<T> =
  | { readonly ownership: 'owned'; readonly resource: T; close(): Promise<void> }
  | { readonly ownership: 'borrowed'; readonly resource: T }

export interface ResourceLease<T> {
  readonly resource: T
  readonly placement: ResourcePlacement
  readonly ownership: RuntimeResource<T>['ownership']
  /** Keep this lease until dispatched work settles. A failed release can be retried. */
  release(): Promise<void>
}

type Start<T> = () => RuntimeResource<T> | Promise<RuntimeResource<T>>

export function resolvePlacement(
  requested: PlacementRequest = 'auto',
  preferred: ResourcePlacement,
  supported: readonly ResourcePlacement[]
): ResourcePlacement {
  const placement = requested === 'auto' ? preferred : requested
  if (!supported.includes(placement)) throw new Error(`Unsupported runtime placement: ${placement}`)
  return placement
}

/** One pool per backend configuration. Share only resources that route their own sessions. */
export function createResourcePool<T>(
  requested: PlacementRequest,
  preferred: ResourcePlacement,
  factories: Partial<Record<ResourcePlacement, Start<T>>>
) {
  const placement = resolvePlacement(requested, preferred, ['shared', 'isolated', 'in-process'])
  const start = factories[placement]
  if (!start) throw new Error(`Unsupported runtime placement: ${placement}`)

  function entry(factory: Start<T>) {
    return { ready: Promise.resolve().then(factory), references: 0, retiring: false }
  }
  let shared: ReturnType<typeof entry> | undefined

  return {
    placement,
    async acquire(): Promise<ResourceLease<T>> {
      const current = placement === 'shared' ? (shared ??= entry(start)) : entry(start)
      if (current.retiring) throw new Error('Runtime resource is closing')
      // Reserve before awaiting startup so a faster caller cannot close a slower caller's resource.
      current.references++
      const value = await current.ready.catch((error: unknown) => {
        if (shared === current) shared = undefined
        throw error
      })
      return createLease(placement, value, async () => {
        if (!current.retiring) {
          current.references--
          if (current.references > 0) return
          current.retiring = true
        }
        if (value.ownership === 'owned') await Promise.resolve().then(() => value.close())
        if (shared === current) shared = undefined
      })
    }
  }
}

function createLease<T>(
  placement: ResourcePlacement,
  value: RuntimeResource<T>,
  retire: () => Promise<void>
): ResourceLease<T> {
  let releasing: Promise<void> | undefined
  return {
    placement,
    resource: value.resource,
    ownership: value.ownership,
    release() {
      if (releasing) return releasing
      releasing = retire().catch((error: unknown) => {
        releasing = undefined
        throw error
      })
      return releasing
    }
  }
}

/** Adopt an existing resource without starting a factory or allocating a pool. */
export function leaseResource<T>(
  placement: Exclude<ResourcePlacement, 'shared'>,
  value: RuntimeResource<T>
): ResourceLease<T> {
  return createLease(placement, value, async () => {
    if (value.ownership === 'owned') await Promise.resolve().then(() => value.close())
  })
}
