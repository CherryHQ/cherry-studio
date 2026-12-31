import type { ResolvedModelRoute } from '../route/resolveRoute'
import type { RuntimeModel } from '../types/model'
import type { RuntimeProvider } from '../types/provider'

/** Failure categories eligible for temporary candidate cooldown. */
export type CooldownFailureKind = 'rate_limit' | 'quota' | 'server_error' | 'timeout'

/** Uniform routing unit representing an API key, OAuth/subscription seat, or fallback model target. */
export interface Seat {
  readonly key: string
  readonly account?: boolean
  readonly used?: number
  readonly resetAtMs?: readonly number[]
  readonly weight?: number
  readonly resting: boolean
  readonly spent: boolean
  readonly tokens?: number
  readonly free?: boolean
  readonly left?: number
  readonly leftUnit?: string
}

/** Concrete target candidate inside a `RoutingPlan`. */
export interface RouteCandidate<
  TProvider extends RuntimeProvider = RuntimeProvider,
  TModel extends RuntimeModel = RuntimeModel
> {
  readonly seatKey: string
  readonly provider: TProvider
  readonly model: TModel
  readonly credentialRef: string
  readonly account?: boolean
  readonly weight?: number
  readonly used?: number
  readonly resetAtMs?: readonly number[]
  readonly tokens?: number
  readonly free?: boolean
  readonly left?: number
  readonly leftUnit?: string
}

/** Pure ordering strategy over seats. Strategies never perform I/O, failover, or state mutation. */
export interface RoutingStrategy {
  readonly id: string
  readonly order: (poolId: string, seats: readonly Seat[]) => number[]
  readonly exact?: boolean
  readonly byUse?: boolean
  readonly byFree?: boolean
}

export type AffinityMode = 'auto' | 'session' | 'turn' | 'off'

export interface AffinityRecord {
  readonly mode: AffinityMode
  readonly lastSeatKey: string
  readonly withinTurn?: boolean
  readonly updatedAtMs: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly vendorHint?: string
}

export interface AffinityStore {
  get(conversationId: string): AffinityRecord | undefined
  set(conversationId: string, record: AffinityRecord): void
  delete?(conversationId: string): void
}

export interface CooldownStore {
  isResting(seatKey: string, nowMs: number): boolean
  isSpent(seatKey: string, nowMs: number): boolean
  markFailure(seatKey: string, kind: CooldownFailureKind, nowMs: number, retryAfterMs?: number): void
  markSuccess(seatKey: string): void
}

export interface RoutingPlan<
  TProvider extends RuntimeProvider = RuntimeProvider,
  TModel extends RuntimeModel = RuntimeModel
> {
  readonly poolId: string
  readonly strategy?: RoutingStrategy
  readonly candidates: readonly RouteCandidate<TProvider, TModel>[]
  readonly maxAttempts?: number
  readonly affinity?: {
    readonly conversationId: string
    readonly mode?: AffinityMode
    readonly withinTurn?: boolean
  }
}

export interface AttemptTarget {
  readonly seatKey: string
  readonly attemptIndex: number
  readonly route: ResolvedModelRoute
}

export interface AttemptHooks<TPayload> {
  /** Per-attempt payload transform isolated to this candidate; never mutates subsequent fallback candidates. */
  readonly onTry?: (payload: TPayload, target: AttemptTarget) => TPayload | Promise<TPayload>
  /** Pre-dispatch filter to skip an ineligible candidate without triggering cooldown. */
  readonly filterCandidate?: (
    candidate: RouteCandidate,
    route: ResolvedModelRoute
  ) =>
    | { readonly skip: boolean; readonly reason?: string }
    | Promise<{ readonly skip: boolean; readonly reason?: string }>
  readonly onSwitch?: (event: {
    readonly fromSeatKey: string
    readonly toSeatKey: string
    readonly error: unknown
    readonly attemptIndex: number
  }) => void
  readonly onAnswered?: (target: AttemptTarget) => void
}
