export interface LifecycleMachineConfig {
  readonly crashWindowMs: number
  readonly maxCrashesInWindow: number
  readonly retireWaitMs: number
}

export const DEFAULT_LIFECYCLE_CONFIG: LifecycleMachineConfig = {
  crashWindowMs: 60_000,
  maxCrashesInWindow: 3,
  retireWaitMs: 10_000
}

export type PluginLifecycleState<THandle = unknown> =
  | {
      readonly kind: 'dormant'
      readonly generation: number
      readonly crashTimestamps: readonly number[]
    }
  | {
      readonly kind: 'activating'
      readonly generation: number
      readonly handlePromise: Promise<THandle>
      readonly crashTimestamps?: readonly number[]
      readonly rollbackOnFailure?: boolean
    }
  | {
      readonly kind: 'active'
      readonly generation: number
      readonly handle: THandle
      readonly crashTimestamps?: readonly number[]
      readonly highWaterGeneration?: number
      readonly retiring?: {
        readonly generation: number
        readonly handle: THandle
        readonly deadlineAt: number
      }
    }
  | {
      readonly kind: 'updating'
      readonly generation: number
      readonly previous: { readonly generation: number; readonly handle: THandle }
      readonly nextPromise: Promise<THandle>
      readonly crashTimestamps?: readonly number[]
    }
  | {
      readonly kind: 'draining'
      readonly generation: number
      readonly target: 'disabled' | 'uninstalling'
    }
  | {
      readonly kind: 'faulted'
      readonly generation: number
      readonly lastError: string
    }
  | {
      readonly kind: 'disposed'
      readonly generation: number
      readonly reason: 'disabled' | 'uninstalled'
    }

export type PluginLifecycleEvent<THandle = unknown> =
  | { readonly type: 'activate_start'; readonly handlePromise: Promise<THandle> }
  | { readonly type: 'replace_activating_start'; readonly handlePromise: Promise<THandle> }
  | { readonly type: 'activate_success'; readonly generation: number; readonly handle: THandle }
  | { readonly type: 'activate_failure'; readonly generation: number; readonly error: string }
  | { readonly type: 'update_start'; readonly nextPromise: Promise<THandle> }
  | { readonly type: 'update_success'; readonly generation: number; readonly handle: THandle; readonly now: number }
  | { readonly type: 'update_failure'; readonly generation: number; readonly error: string }
  | { readonly type: 'retire_complete'; readonly generation: number }
  | { readonly type: 'retire_timeout'; readonly generation: number }
  | { readonly type: 'reclaim_idle' }
  | { readonly type: 'worker_crashed'; readonly generation: number; readonly now: number; readonly error: string }
  | { readonly type: 'disable' }
  | { readonly type: 'uninstall' }
  | { readonly type: 'drain_complete'; readonly generation: number }
  | { readonly type: 'enable' }
  | { readonly type: 'retry' }

export type PluginLifecycleEffect<THandle = unknown> =
  | { readonly type: 'begin_activation'; readonly generation: number }
  | { readonly type: 'publish_routes'; readonly generation: number }
  | { readonly type: 'abort_in_flight'; readonly generation: number }
  | {
      readonly type: 'deactivate_handle'
      readonly handle: THandle
      readonly generation: number
      readonly reason: 'disable' | 'uninstall' | 'reclaim' | 'drained' | 'retire_timeout' | 'superseded'
    }
  | {
      readonly type: 'dispose_handle'
      readonly handle: THandle
      readonly generation: number
      readonly reason: 'stale' | 'crashed'
    }
  | { readonly type: 'schedule_retire_deadline'; readonly generation: number; readonly deadlineAt: number }
  | { readonly type: 'revoke_and_purge' }
  | { readonly type: 'broadcast_state' }

export interface LifecycleTransitionResult<THandle = unknown> {
  readonly nextState: PluginLifecycleState<THandle>
  readonly effects: readonly PluginLifecycleEffect<THandle>[]
}

/** Records a crash timestamp in a sliding window and reports whether the circuit breaker trips. */
export function recordCrashInWindow(
  crashTimestamps: readonly number[],
  now: number,
  windowMs = DEFAULT_LIFECYCLE_CONFIG.crashWindowMs,
  maxCrashes = DEFAULT_LIFECYCLE_CONFIG.maxCrashesInWindow
): { readonly crashTimestamps: readonly number[]; readonly tripped: boolean } {
  const recent = crashTimestamps.filter((ts) => now - ts >= 0 && now - ts <= windowMs)
  const next = [...recent, now]
  return {
    crashTimestamps: next,
    tripped: next.length >= maxCrashes
  }
}

/** Synchronous zero-await check used by capability boundaries to fence stale generations. */
export function isGenerationActive<THandle>(state: PluginLifecycleState<THandle>, generation: number): boolean {
  switch (state.kind) {
    case 'activating':
      return state.generation === generation
    case 'active':
      return state.generation === generation || state.retiring?.generation === generation
    case 'updating':
      return state.generation === generation || state.previous.generation === generation
    case 'dormant':
    case 'draining':
    case 'faulted':
    case 'disposed':
      return false
  }
}

export function createInitialLifecycleState<THandle = unknown>(initialGeneration = 0): PluginLifecycleState<THandle> {
  return { kind: 'dormant', generation: initialGeneration, crashTimestamps: [] }
}

function nextGeneration<THandle>(state: PluginLifecycleState<THandle>): number {
  const highWater = state.kind === 'active' ? (state.highWaterGeneration ?? state.generation) : state.generation
  return Math.max(state.generation, highWater) + 1
}

function getCrashTimestamps<THandle>(state: PluginLifecycleState<THandle>): readonly number[] {
  if ('crashTimestamps' in state && state.crashTimestamps) {
    return state.crashTimestamps
  }
  return []
}

function handleCrashEvent<THandle>(
  state: PluginLifecycleState<THandle>,
  event: Extract<PluginLifecycleEvent<THandle>, { type: 'worker_crashed' }>,
  config: LifecycleMachineConfig
): LifecycleTransitionResult<THandle> {
  if (state.kind === 'activating' && state.generation === event.generation) {
    const gen = nextGeneration(state)
    const effects: PluginLifecycleEffect<THandle>[] = [
      { type: 'abort_in_flight', generation: event.generation },
      { type: 'broadcast_state' }
    ]
    if (state.rollbackOnFailure) {
      return {
        nextState: { kind: 'dormant', generation: gen, crashTimestamps: state.crashTimestamps ?? [] },
        effects
      }
    }
    return {
      nextState: { kind: 'faulted', generation: gen, lastError: event.error },
      effects
    }
  }

  if (state.kind === 'active') {
    if (state.retiring && state.retiring.generation === event.generation) {
      return {
        nextState: {
          kind: 'active',
          generation: state.generation,
          handle: state.handle,
          ...(state.crashTimestamps ? { crashTimestamps: state.crashTimestamps } : {}),
          ...(state.highWaterGeneration !== undefined ? { highWaterGeneration: state.highWaterGeneration } : {})
        },
        effects: [
          { type: 'abort_in_flight', generation: event.generation },
          {
            type: 'dispose_handle',
            handle: state.retiring.handle,
            generation: state.retiring.generation,
            reason: 'crashed'
          }
        ]
      }
    }
    if (state.generation !== event.generation) {
      return { nextState: state, effects: [] }
    }

    const gen = nextGeneration(state)
    const windowResult = recordCrashInWindow(
      getCrashTimestamps(state),
      event.now,
      config.crashWindowMs,
      config.maxCrashesInWindow
    )
    const effects: PluginLifecycleEffect<THandle>[] = [
      { type: 'abort_in_flight', generation: event.generation },
      { type: 'dispose_handle', handle: state.handle, generation: state.generation, reason: 'crashed' }
    ]
    if (state.retiring) {
      effects.push({
        type: 'deactivate_handle',
        handle: state.retiring.handle,
        generation: state.retiring.generation,
        reason: 'superseded'
      })
    }
    effects.push({ type: 'broadcast_state' })

    if (windowResult.tripped) {
      return {
        nextState: { kind: 'faulted', generation: gen, lastError: event.error },
        effects
      }
    }
    return {
      nextState: { kind: 'dormant', generation: gen, crashTimestamps: windowResult.crashTimestamps },
      effects
    }
  }

  if (state.kind === 'updating') {
    if (state.generation === event.generation) {
      return transitionLifecycleState(
        state,
        { type: 'update_failure', generation: event.generation, error: event.error },
        config
      )
    }
    if (state.previous.generation === event.generation) {
      const gen = nextGeneration(state)
      const windowResult = recordCrashInWindow(
        getCrashTimestamps(state),
        event.now,
        config.crashWindowMs,
        config.maxCrashesInWindow
      )
      const effects: PluginLifecycleEffect<THandle>[] = [
        { type: 'abort_in_flight', generation: state.previous.generation },
        { type: 'abort_in_flight', generation: state.generation },
        {
          type: 'dispose_handle',
          handle: state.previous.handle,
          generation: state.previous.generation,
          reason: 'crashed'
        },
        { type: 'broadcast_state' }
      ]
      return {
        nextState: windowResult.tripped
          ? { kind: 'faulted', generation: gen, lastError: event.error }
          : { kind: 'dormant', generation: gen, crashTimestamps: windowResult.crashTimestamps },
        effects
      }
    }
  }

  return { nextState: state, effects: [] }
}

/** Pure reducer driving `PluginLifecycleState` transitions and side-effect intents. */
export function transitionLifecycleState<THandle = unknown>(
  state: PluginLifecycleState<THandle>,
  event: PluginLifecycleEvent<THandle>,
  config: LifecycleMachineConfig = DEFAULT_LIFECYCLE_CONFIG
): LifecycleTransitionResult<THandle> {
  switch (event.type) {
    case 'activate_start': {
      if (state.kind !== 'dormant') {
        return { nextState: state, effects: [] }
      }
      const generation = nextGeneration(state)
      return {
        nextState: {
          kind: 'activating',
          generation,
          handlePromise: event.handlePromise,
          crashTimestamps: state.crashTimestamps
        },
        effects: [{ type: 'begin_activation', generation }]
      }
    }

    case 'replace_activating_start': {
      if (state.kind !== 'activating') {
        return { nextState: state, effects: [] }
      }
      const generation = nextGeneration(state)
      return {
        nextState: {
          kind: 'activating',
          generation,
          handlePromise: event.handlePromise,
          crashTimestamps: state.crashTimestamps,
          rollbackOnFailure: true
        },
        effects: [
          { type: 'abort_in_flight', generation: state.generation },
          { type: 'begin_activation', generation }
        ]
      }
    }

    case 'activate_success': {
      if (state.kind !== 'activating' || state.generation !== event.generation) {
        return {
          nextState: state,
          effects: [{ type: 'dispose_handle', handle: event.handle, generation: event.generation, reason: 'stale' }]
        }
      }
      return {
        nextState: {
          kind: 'active',
          generation: state.generation,
          handle: event.handle,
          ...(state.crashTimestamps ? { crashTimestamps: state.crashTimestamps } : {})
        },
        effects: [{ type: 'publish_routes', generation: state.generation }, { type: 'broadcast_state' }]
      }
    }

    case 'activate_failure': {
      if (state.kind !== 'activating' || state.generation !== event.generation) {
        return { nextState: state, effects: [] }
      }
      const generation = nextGeneration(state)
      const effects: PluginLifecycleEffect<THandle>[] = [
        { type: 'abort_in_flight', generation: state.generation },
        { type: 'broadcast_state' }
      ]
      if (state.rollbackOnFailure) {
        return {
          nextState: { kind: 'dormant', generation, crashTimestamps: state.crashTimestamps ?? [] },
          effects
        }
      }
      return {
        nextState: { kind: 'faulted', generation, lastError: event.error },
        effects
      }
    }

    case 'update_start': {
      if (state.kind !== 'active') {
        return { nextState: state, effects: [] }
      }
      const generation = nextGeneration(state)
      const effects: PluginLifecycleEffect<THandle>[] = []
      if (state.retiring) {
        effects.push({
          type: 'deactivate_handle',
          handle: state.retiring.handle,
          generation: state.retiring.generation,
          reason: 'superseded'
        })
      }
      effects.push({ type: 'begin_activation', generation })
      return {
        nextState: {
          kind: 'updating',
          generation,
          previous: { generation: state.generation, handle: state.handle },
          nextPromise: event.nextPromise,
          ...(state.crashTimestamps ? { crashTimestamps: state.crashTimestamps } : {})
        },
        effects
      }
    }

    case 'update_success': {
      if (state.kind !== 'updating' || state.generation !== event.generation) {
        return {
          nextState: state,
          effects: [{ type: 'dispose_handle', handle: event.handle, generation: event.generation, reason: 'stale' }]
        }
      }
      const deadlineAt = event.now + config.retireWaitMs
      return {
        nextState: {
          kind: 'active',
          generation: state.generation,
          handle: event.handle,
          ...(state.crashTimestamps ? { crashTimestamps: state.crashTimestamps } : {}),
          retiring: {
            generation: state.previous.generation,
            handle: state.previous.handle,
            deadlineAt
          }
        },
        effects: [
          { type: 'publish_routes', generation: state.generation },
          { type: 'schedule_retire_deadline', generation: state.previous.generation, deadlineAt },
          { type: 'broadcast_state' }
        ]
      }
    }

    case 'update_failure': {
      if (state.kind !== 'updating' || state.generation !== event.generation) {
        return { nextState: state, effects: [] }
      }
      return {
        nextState: {
          kind: 'active',
          generation: state.previous.generation,
          handle: state.previous.handle,
          highWaterGeneration: state.generation,
          ...(state.crashTimestamps ? { crashTimestamps: state.crashTimestamps } : {})
        },
        effects: [{ type: 'abort_in_flight', generation: state.generation }, { type: 'broadcast_state' }]
      }
    }

    case 'retire_complete':
    case 'retire_timeout': {
      if (state.kind !== 'active' || !state.retiring || state.retiring.generation !== event.generation) {
        return { nextState: state, effects: [] }
      }
      const effects: PluginLifecycleEffect<THandle>[] = []
      if (event.type === 'retire_timeout') {
        effects.push({ type: 'abort_in_flight', generation: state.retiring.generation })
      }
      effects.push({
        type: 'deactivate_handle',
        handle: state.retiring.handle,
        generation: state.retiring.generation,
        reason: event.type === 'retire_timeout' ? 'retire_timeout' : 'drained'
      })
      return {
        nextState: {
          kind: 'active',
          generation: state.generation,
          handle: state.handle,
          ...(state.crashTimestamps ? { crashTimestamps: state.crashTimestamps } : {}),
          ...(state.highWaterGeneration !== undefined ? { highWaterGeneration: state.highWaterGeneration } : {})
        },
        effects
      }
    }

    case 'reclaim_idle': {
      if (state.kind !== 'active') {
        return { nextState: state, effects: [] }
      }
      const generation = nextGeneration(state)
      const effects: PluginLifecycleEffect<THandle>[] = [
        { type: 'deactivate_handle', handle: state.handle, generation: state.generation, reason: 'reclaim' }
      ]
      if (state.retiring) {
        effects.push({
          type: 'deactivate_handle',
          handle: state.retiring.handle,
          generation: state.retiring.generation,
          reason: 'reclaim'
        })
      }
      effects.push({ type: 'broadcast_state' })
      return {
        nextState: {
          kind: 'dormant',
          generation,
          crashTimestamps: state.crashTimestamps ?? []
        },
        effects
      }
    }

    case 'worker_crashed':
      return handleCrashEvent(state, event, config)

    case 'disable': {
      if (state.kind === 'disposed' || state.kind === 'draining') {
        return { nextState: state, effects: [] }
      }
      const generation = nextGeneration(state)
      if (state.kind === 'dormant' || state.kind === 'faulted') {
        return {
          nextState: { kind: 'disposed', generation, reason: 'disabled' },
          effects: [{ type: 'broadcast_state' }]
        }
      }

      const effects: PluginLifecycleEffect<THandle>[] = []
      if (state.kind === 'activating') {
        effects.push({ type: 'abort_in_flight', generation: state.generation })
      } else if (state.kind === 'active') {
        effects.push({ type: 'abort_in_flight', generation: state.generation })
        effects.push({
          type: 'deactivate_handle',
          handle: state.handle,
          generation: state.generation,
          reason: 'disable'
        })
        if (state.retiring) {
          effects.push({ type: 'abort_in_flight', generation: state.retiring.generation })
          effects.push({
            type: 'deactivate_handle',
            handle: state.retiring.handle,
            generation: state.retiring.generation,
            reason: 'disable'
          })
        }
      } else if (state.kind === 'updating') {
        effects.push({ type: 'abort_in_flight', generation: state.generation })
        effects.push({ type: 'abort_in_flight', generation: state.previous.generation })
        effects.push({
          type: 'deactivate_handle',
          handle: state.previous.handle,
          generation: state.previous.generation,
          reason: 'disable'
        })
      }
      effects.push({ type: 'broadcast_state' })
      return {
        nextState: { kind: 'draining', generation, target: 'disabled' },
        effects
      }
    }

    case 'uninstall': {
      if (state.kind === 'disposed' && state.reason === 'uninstalled') {
        return { nextState: state, effects: [] }
      }
      if (state.kind === 'draining' && state.target === 'uninstalling') {
        return { nextState: state, effects: [] }
      }
      const generation = nextGeneration(state)
      const effects: PluginLifecycleEffect<THandle>[] = []

      if (state.kind === 'activating') {
        effects.push({ type: 'abort_in_flight', generation: state.generation })
      } else if (state.kind === 'active') {
        effects.push({ type: 'abort_in_flight', generation: state.generation })
        effects.push({
          type: 'deactivate_handle',
          handle: state.handle,
          generation: state.generation,
          reason: 'uninstall'
        })
        if (state.retiring) {
          effects.push({ type: 'abort_in_flight', generation: state.retiring.generation })
          effects.push({
            type: 'deactivate_handle',
            handle: state.retiring.handle,
            generation: state.retiring.generation,
            reason: 'uninstall'
          })
        }
      } else if (state.kind === 'updating') {
        effects.push({ type: 'abort_in_flight', generation: state.generation })
        effects.push({ type: 'abort_in_flight', generation: state.previous.generation })
        effects.push({
          type: 'deactivate_handle',
          handle: state.previous.handle,
          generation: state.previous.generation,
          reason: 'uninstall'
        })
      }

      effects.push({ type: 'revoke_and_purge' }, { type: 'broadcast_state' })
      return {
        nextState: { kind: 'draining', generation, target: 'uninstalling' },
        effects
      }
    }

    case 'drain_complete': {
      if (state.kind !== 'draining' || state.generation !== event.generation) {
        return { nextState: state, effects: [] }
      }
      return {
        nextState: {
          kind: 'disposed',
          generation: state.generation,
          reason: state.target === 'uninstalling' ? 'uninstalled' : 'disabled'
        },
        effects: [{ type: 'broadcast_state' }]
      }
    }

    case 'enable': {
      if (state.kind !== 'disposed' || state.reason !== 'disabled') {
        return { nextState: state, effects: [] }
      }
      return {
        nextState: { kind: 'dormant', generation: state.generation, crashTimestamps: [] },
        effects: [{ type: 'broadcast_state' }]
      }
    }

    case 'retry': {
      if (state.kind !== 'faulted') {
        return { nextState: state, effects: [] }
      }
      return {
        nextState: { kind: 'dormant', generation: state.generation, crashTimestamps: [] },
        effects: [{ type: 'broadcast_state' }]
      }
    }
  }
}
