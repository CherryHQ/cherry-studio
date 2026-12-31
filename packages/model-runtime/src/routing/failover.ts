import { type ResolvedModelRoute, resolveRoute, type ResolveRouteIntent } from '../route/resolveRoute'
import { classifyCooldownFailure, isAbortLikeError } from './cooldown'
import { orderPlanCandidates } from './strategies'
import type { AffinityStore, AttemptHooks, AttemptTarget, CooldownStore, RouteCandidate, RoutingPlan } from './types'

export interface FailoverRuntimeOptions {
  readonly cooldownStore?: CooldownStore
  readonly affinityStore?: AffinityStore
  readonly now?: () => number
  readonly resolveRouteIntent?: ResolveRouteIntent
  readonly shouldSwitch?: (error: unknown, candidate: RouteCandidate) => boolean
}

export interface StreamFailoverResult<TPart> {
  readonly stream: AsyncIterable<TPart>
  readonly answeredTarget: () => AttemptTarget | undefined
}

/**
 * Executes a streaming request across ordered `RoutingPlan` candidates with a
 * strict pre-first-content failover gate:
 * - Holds stream parts until `isContentPart(part)` returns true.
 * - Fails over silently on eligible pre-content errors, updating `CooldownStore`.
 * - Locks onto the candidate once the first real content part is emitted.
 */
export async function executeStreamWithFailover<TPayload, TPart>(input: {
  readonly plan: RoutingPlan
  readonly payload: TPayload
  readonly invoke: (
    candidate: RouteCandidate,
    route: ResolvedModelRoute,
    payload: TPayload,
    attemptIndex: number
  ) => Promise<AsyncIterable<TPart>>
  readonly isContentPart: (part: TPart) => boolean
  readonly extractStreamError?: (part: TPart) => unknown
  readonly hooks?: AttemptHooks<TPayload>
  readonly options?: FailoverRuntimeOptions
}): Promise<StreamFailoverResult<TPart>> {
  const now = input.options?.now ?? Date.now
  const ordered = orderPlanCandidates(input.plan, {
    cooldownStore: input.options?.cooldownStore,
    affinityStore: input.options?.affinityStore,
    nowMs: now()
  })

  if (ordered.length === 0) {
    throw new Error(`RoutingPlan "${input.plan.poolId}" has no candidates`)
  }

  let answered: AttemptTarget | undefined

  async function* run(): AsyncIterable<TPart> {
    let lastError: unknown
    let attempted = 0

    for (let i = 0; i < ordered.length; i++) {
      const candidate = ordered[i]
      const route = resolveRoute(candidate.provider, candidate.model, input.options?.resolveRouteIntent)

      if (input.hooks?.filterCandidate) {
        const verdict = await input.hooks.filterCandidate(candidate, route)
        if (verdict.skip) continue
      }

      const target: AttemptTarget = { seatKey: candidate.seatKey, attemptIndex: attempted, route }
      attempted += 1
      const attemptPayload = input.hooks?.onTry ? await input.hooks.onTry(input.payload, target) : input.payload

      let locked = false
      const held: TPart[] = []

      try {
        const stream = await input.invoke(candidate, route, attemptPayload, target.attemptIndex)
        for await (const part of stream) {
          const partError = input.extractStreamError?.(part)
          if (partError !== undefined && !locked) {
            throw partError
          }
          if (locked) {
            yield part
            continue
          }
          held.push(part)
          if (input.isContentPart(part)) {
            locked = true
            answered = target
            input.options?.cooldownStore?.markSuccess(candidate.seatKey)
            if (input.plan.affinity && input.plan.affinity.mode !== 'off') {
              input.options?.affinityStore?.set(input.plan.affinity.conversationId, {
                mode: input.plan.affinity.mode ?? 'auto',
                lastSeatKey: candidate.seatKey,
                withinTurn: input.plan.affinity.withinTurn,
                updatedAtMs: now(),
                vendorHint: route.providerId
              })
            }
            input.hooks?.onAnswered?.(target)
            for (const buffered of held) yield buffered
            held.length = 0
          }
        }

        // Stream ended cleanly (even if no content part matched, flush buffered metadata/finish parts).
        if (!locked) {
          answered = target
          input.options?.cooldownStore?.markSuccess(candidate.seatKey)
          input.hooks?.onAnswered?.(target)
          for (const buffered of held) yield buffered
        }
        return
      } catch (error) {
        lastError = error
        if (locked || isAbortLikeError(error)) {
          throw error
        }

        const failure = classifyCooldownFailure(error, now())
        if (failure) {
          input.options?.cooldownStore?.markFailure(candidate.seatKey, failure.kind, now(), failure.retryAfterMs)
        }

        const canSwitch =
          i < ordered.length - 1 &&
          (input.options?.shouldSwitch ? input.options.shouldSwitch(error, candidate) : failure !== undefined)
        if (!canSwitch) {
          throw error
        }

        input.hooks?.onSwitch?.({
          fromSeatKey: candidate.seatKey,
          toSeatKey: ordered[i + 1].seatKey,
          error,
          attemptIndex: target.attemptIndex
        })
      }
    }

    throw lastError ?? new Error(`RoutingPlan "${input.plan.poolId}" skipped all candidates`)
  }

  return {
    stream: run(),
    answeredTarget: () => answered
  }
}

/** Executes a non-streaming request across ordered `RoutingPlan` candidates with cooldown & failover. */
export async function executeValueWithFailover<TPayload, TResult>(input: {
  readonly plan: RoutingPlan
  readonly payload: TPayload
  readonly invoke: (
    candidate: RouteCandidate,
    route: ResolvedModelRoute,
    payload: TPayload,
    attemptIndex: number
  ) => Promise<TResult>
  readonly hooks?: AttemptHooks<TPayload>
  readonly options?: FailoverRuntimeOptions
}): Promise<{ readonly result: TResult; readonly target: AttemptTarget }> {
  const now = input.options?.now ?? Date.now
  const ordered = orderPlanCandidates(input.plan, {
    cooldownStore: input.options?.cooldownStore,
    affinityStore: input.options?.affinityStore,
    nowMs: now()
  })

  if (ordered.length === 0) {
    throw new Error(`RoutingPlan "${input.plan.poolId}" has no candidates`)
  }

  let lastError: unknown
  let attempted = 0

  for (let i = 0; i < ordered.length; i++) {
    const candidate = ordered[i]
    const route = resolveRoute(candidate.provider, candidate.model, input.options?.resolveRouteIntent)

    if (input.hooks?.filterCandidate) {
      const verdict = await input.hooks.filterCandidate(candidate, route)
      if (verdict.skip) continue
    }

    const target: AttemptTarget = { seatKey: candidate.seatKey, attemptIndex: attempted, route }
    attempted += 1
    const attemptPayload = input.hooks?.onTry ? await input.hooks.onTry(input.payload, target) : input.payload

    try {
      const result = await input.invoke(candidate, route, attemptPayload, target.attemptIndex)
      input.options?.cooldownStore?.markSuccess(candidate.seatKey)
      if (input.plan.affinity && input.plan.affinity.mode !== 'off') {
        input.options?.affinityStore?.set(input.plan.affinity.conversationId, {
          mode: input.plan.affinity.mode ?? 'auto',
          lastSeatKey: candidate.seatKey,
          withinTurn: input.plan.affinity.withinTurn,
          updatedAtMs: now(),
          vendorHint: route.providerId
        })
      }
      input.hooks?.onAnswered?.(target)
      return { result, target }
    } catch (error) {
      lastError = error
      if (isAbortLikeError(error)) throw error

      const failure = classifyCooldownFailure(error, now())
      if (failure) {
        input.options?.cooldownStore?.markFailure(candidate.seatKey, failure.kind, now(), failure.retryAfterMs)
      }

      const canSwitch =
        i < ordered.length - 1 &&
        (input.options?.shouldSwitch ? input.options.shouldSwitch(error, candidate) : failure !== undefined)
      if (!canSwitch) throw error

      input.hooks?.onSwitch?.({
        fromSeatKey: candidate.seatKey,
        toSeatKey: ordered[i + 1].seatKey,
        error,
        attemptIndex: target.attemptIndex
      })
    }
  }

  throw lastError ?? new Error(`RoutingPlan "${input.plan.poolId}" skipped all candidates`)
}

/**
 * Runs an ordered candidate sequence where each candidate is resolved lazily per
 * attempt (e.g., HTTP gateway / agent routing plans) and fails over when
 * `shouldSwitch` accepts a pre-content error.
 */
export async function executeCandidateSequence<TCandidate, TResult>(input: {
  readonly candidates: readonly TCandidate[]
  readonly invoke: (
    candidate: TCandidate,
    context: { readonly index: number; readonly isLast: boolean }
  ) => Promise<TResult>
  readonly shouldSwitch: (error: unknown, candidate: TCandidate, index: number) => boolean
  readonly onSwitch?: (info: {
    readonly from: TCandidate
    readonly to: TCandidate
    readonly error: unknown
    readonly index: number
  }) => void
  readonly emptyMessage?: string
}): Promise<TResult> {
  if (input.candidates.length === 0) {
    throw new Error(input.emptyMessage ?? 'Candidate failover sequence has no candidates')
  }

  let lastError: unknown
  for (let index = 0; index < input.candidates.length; index++) {
    const candidate = input.candidates[index]
    const isLast = index === input.candidates.length - 1
    try {
      return await input.invoke(candidate, { index, isLast })
    } catch (error) {
      lastError = error
      if (isLast || isAbortLikeError(error) || !input.shouldSwitch(error, candidate, index)) {
        throw error
      }
      input.onSwitch?.({ from: candidate, to: input.candidates[index + 1], error, index })
    }
  }

  throw lastError ?? new Error(input.emptyMessage ?? 'Candidate failover sequence ran out of attempts')
}

/**
 * Runs an ordered streaming candidate sequence with a pre-first-content hold buffer:
 * events are buffered until `isContentPart(part)` is true; if the candidate signals a
 * pre-content switch (`didSwitch()`), buffered events are discarded cleanly and the
 * next candidate is attempted.
 */
export async function executeBufferedStreamSequence<
  TCandidate,
  TStream extends AsyncIterable<any>,
  TPart = TStream extends AsyncIterable<infer P> ? P : never
>(input: {
  readonly candidates: readonly TCandidate[]
  readonly open: (
    candidate: TCandidate,
    context: { readonly index: number; readonly isLast: boolean }
  ) => Promise<{
    readonly stream: TStream
    readonly didSwitch: () => boolean
  }>
  readonly isContentPart: (part: TPart) => boolean
  readonly onFirstContent?: (part: TPart, candidate: TCandidate, index: number) => void
  readonly onEmit: (part: TPart) => void
  readonly onComplete: (stream: TStream, candidate: TCandidate, index: number) => Promise<void> | void
  readonly onSwitch?: (info: { readonly from: TCandidate; readonly to: TCandidate; readonly index: number }) => void
}): Promise<void> {
  for (let index = 0; index < input.candidates.length; index++) {
    const candidate = input.candidates[index]
    const isLast = index === input.candidates.length - 1
    const { stream, didSwitch } = await input.open(candidate, { index, isLast })
    const held: TPart[] = []
    let flowing = false

    for await (const part of stream) {
      if (flowing) {
        input.onEmit(part)
        continue
      }
      if (didSwitch()) break
      held.push(part)
      if (!input.isContentPart(part)) continue
      input.onFirstContent?.(part, candidate, index)
      flowing = true
      for (const buffered of held) input.onEmit(buffered)
      held.length = 0
    }

    if (!flowing && didSwitch() && !isLast) {
      input.onSwitch?.({ from: candidate, to: input.candidates[index + 1], index })
      continue
    }

    await input.onComplete(stream, candidate, index)
    return
  }
}
