import { isAffinityWarm } from './affinity'
import type { AffinityStore, CooldownStore, RouteCandidate, RoutingPlan, RoutingStrategy, Seat } from './types'

function seatHealthTier(seat: Seat): number {
  if (seat.spent) return 2
  if (seat.resting) return 1
  return 0
}

/** Preserves declared candidate order while pushing resting/spent seats behind healthy ones. */
export const orderStrategy: RoutingStrategy = {
  id: 'order',
  exact: true,
  order: (_poolId, seats) =>
    seats
      .map((seat, index) => ({ seat, index }))
      .sort((a, b) => seatHealthTier(a.seat) - seatHealthTier(b.seat) || a.index - b.index)
      .map((entry) => entry.index)
}

/** Favors candidates with lowest recent token usage (decayed token counter), keeping healthy seats first. */
export const usageStrategy: RoutingStrategy = {
  id: 'usage',
  byUse: true,
  order: (_poolId, seats) =>
    seats
      .map((seat, index) => ({ seat, index }))
      .sort((a, b) => {
        const tierDiff = seatHealthTier(a.seat) - seatHealthTier(b.seat)
        if (tierDiff !== 0) return tierDiff
        const tokenDiff = (a.seat.tokens ?? 0) - (b.seat.tokens ?? 0)
        if (tokenDiff !== 0) return tokenDiff
        return a.index - b.index
      })
      .map((entry) => entry.index)
}

/**
 * Smart quota-aware ordering: prefers healthy seats with room (<90% used), draining soonest-resetting
 * allowances first, then highest weight / lowest recent token usage.
 */
export const smartStrategy: RoutingStrategy = {
  id: 'smart',
  byUse: true,
  order: (_poolId, seats) =>
    seats
      .map((seat, index) => ({ seat, index }))
      .sort((a, b) => {
        const tierDiff = seatHealthTier(a.seat) - seatHealthTier(b.seat)
        if (tierDiff !== 0) return tierDiff

        const aLow = (a.seat.used ?? 0) >= 90 ? 1 : 0
        const bLow = (b.seat.used ?? 0) >= 90 ? 1 : 0
        if (aLow !== bLow) return aLow - bLow

        const aReset = a.seat.resetAtMs?.[0] ?? Number.POSITIVE_INFINITY
        const bReset = b.seat.resetAtMs?.[0] ?? Number.POSITIVE_INFINITY
        if (aReset !== bReset) return aReset - bReset

        const weightDiff = (b.seat.weight ?? 1) - (a.seat.weight ?? 1)
        if (weightDiff !== 0) return weightDiff

        const tokenDiff = (a.seat.tokens ?? 0) - (b.seat.tokens ?? 0)
        if (tokenDiff !== 0) return tokenDiff
        return a.index - b.index
      })
      .map((entry) => entry.index)
}

/** Creates a stateful round-robin rotation strategy scoped to its own cursor map. */
export function createRotateStrategy(): RoutingStrategy {
  const cursors = new Map<string, number>()
  return {
    id: 'rotate',
    order: (poolId, seats) => {
      const n = seats.length
      if (n <= 1) return seats.map((_, i) => i)
      const start = (cursors.get(poolId) ?? 0) % n
      cursors.set(poolId, (start + 1) % n)
      const rotated = Array.from({ length: n }, (_, offset) => (start + offset) % n)
      return rotated.sort((a, b) => seatHealthTier(seats[a]) - seatHealthTier(seats[b]))
    }
  }
}

export function buildSeatsFromCandidates(
  candidates: readonly RouteCandidate[],
  cooldownStore: CooldownStore | undefined,
  nowMs: number
): Seat[] {
  return candidates.map((candidate) => ({
    key: candidate.seatKey,
    account: candidate.account,
    used: candidate.used,
    resetAtMs: candidate.resetAtMs,
    weight: candidate.weight,
    resting: cooldownStore?.isResting(candidate.seatKey, nowMs) ?? false,
    spent: cooldownStore?.isSpent(candidate.seatKey, nowMs) ?? false,
    tokens: candidate.tokens,
    free: candidate.free,
    left: candidate.left,
    leftUnit: candidate.leftUnit
  }))
}

/**
 * Orders a `RoutingPlan`'s candidates applying:
 * 1. Strategy ordering over live `CooldownStore` health facts;
 * 2. Warm `AffinityStore` promotion when the sticky seat is healthy (not resting/spent).
 */
export function orderPlanCandidates<TCandidate extends RouteCandidate>(
  plan: RoutingPlan & { readonly candidates: readonly TCandidate[] },
  options: {
    readonly cooldownStore?: CooldownStore
    readonly affinityStore?: AffinityStore
    readonly nowMs?: number
  } = {}
): TCandidate[] {
  const { candidates } = plan
  if (candidates.length <= 1) return [...candidates]

  const nowMs = options.nowMs ?? Date.now()
  const seats = buildSeatsFromCandidates(candidates, options.cooldownStore, nowMs)
  const strategy = plan.strategy ?? orderStrategy
  const indices = strategy.order(plan.poolId, seats)

  const seen = new Set<number>()
  const orderedIndices: number[] = []
  for (const idx of indices) {
    if (idx >= 0 && idx < candidates.length && !seen.has(idx)) {
      seen.add(idx)
      orderedIndices.push(idx)
    }
  }
  for (let i = 0; i < candidates.length; i++) {
    if (!seen.has(i)) orderedIndices.push(i)
  }

  const affinityCfg = plan.affinity
  if (affinityCfg && affinityCfg.mode !== 'off' && options.affinityStore) {
    const record = options.affinityStore.get(affinityCfg.conversationId)
    if (record && isAffinityWarm(record, { nowMs, mode: affinityCfg.mode, withinTurn: affinityCfg.withinTurn })) {
      const stickyPos = orderedIndices.findIndex(
        (idx) => candidates[idx].seatKey === record.lastSeatKey && !seats[idx].resting && !seats[idx].spent
      )
      if (stickyPos > 0) {
        const [stickyIdx] = orderedIndices.splice(stickyPos, 1)
        orderedIndices.unshift(stickyIdx)
      }
    }
  }

  const ordered = orderedIndices.map((idx) => candidates[idx])
  return plan.maxAttempts && plan.maxAttempts > 0 ? ordered.slice(0, plan.maxAttempts) : ordered
}
