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
      let releasing: Promise<void> | undefined
      async function release() {
        if (!current.retiring) {
          current.references--
          if (current.references > 0) return
          current.retiring = true
        }
        // Reserve the close attempt before invoking potentially reentrant host code.
        if (value.ownership === 'owned') await Promise.resolve().then(() => value.close())
        if (shared === current) shared = undefined
      }
      return {
        placement,
        resource: value.resource,
        ownership: value.ownership,
        release: () =>
          (releasing ??= release().catch((error: unknown) => {
            releasing = undefined
            throw error
          }))
      }
    }
  }
}
