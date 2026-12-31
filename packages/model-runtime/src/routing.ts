export {
  CACHE_WORTH_TOKENS,
  DEFAULT_CACHE_COLD_MS,
  EXTENDED_CACHE_COLD_MS,
  InMemoryAffinityStore,
  isAffinityWarm,
  resolveVendorCacheColdMs
} from './routing/affinity'
export {
  classifyCooldownFailure,
  InMemoryCooldownStore,
  isAbortLikeError,
  isUnexecutedNetworkError,
  parseRetryAfterMs
} from './routing/cooldown'
export {
  executeBufferedStreamSequence,
  executeCandidateSequence,
  executeStreamWithFailover,
  executeValueWithFailover,
  type FailoverRuntimeOptions,
  type StreamFailoverResult
} from './routing/failover'
export {
  buildSeatsFromCandidates,
  createRotateStrategy,
  orderPlanCandidates,
  orderStrategy,
  smartStrategy,
  usageStrategy
} from './routing/strategies'
export type {
  AffinityMode,
  AffinityRecord,
  AffinityStore,
  AttemptHooks,
  AttemptTarget,
  CooldownFailureKind,
  CooldownStore,
  RouteCandidate,
  RoutingPlan,
  RoutingStrategy,
  Seat
} from './routing/types'
