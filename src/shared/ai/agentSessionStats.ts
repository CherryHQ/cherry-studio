/**
 * Aggregate performance and cache statistics for one Agent session.
 *
 * Combines provider invocations (`ai_usage_record` linked to messages in the
 * session) with non-gateway local agent turns (`MessageData.localTurnUsage`),
 * matching the non-double-counting boundary of `AiUsageRecordService`.
 */
export interface AgentSessionStats {
  /** Total invocations/turns contributing to this session's statistics. */
  readonly invocationCount: number
  /** Completed assistant turns in the session. */
  readonly turnCount: number
  /** Tool steps recorded inside those turns. */
  readonly toolStepCount: number
  /** Billed input tokens for the session, cache reads and writes included; null when unmeasured. */
  readonly totalInputTokens: number | null
  /** Generated output tokens for the session; null when unmeasured. */
  readonly totalOutputTokens: number | null
  /** Invocations that reported an input measurement; fewer than `invocationCount` makes the total partial. */
  readonly inputMeasurementCount: number
  /** Invocations that reported an output measurement; fewer than `invocationCount` makes the total partial. */
  readonly outputMeasurementCount: number
  /**
   * Messages that contributed usage: completed turns plus any message with linked usage records, so a
   * paused or cancelled turn whose usage still counts is covered too.
   */
  readonly usageMessageCount: number
  /** Of those, the ones reporting both a cache read and a cache write count; fewer makes the cache figures partial. */
  readonly cacheCoveredMessageCount: number
  /** Contributing invocations that reported a cache read count; zero means the bucket was never observed. */
  readonly cacheReadMeasurementCount: number
  /** Contributing invocations that reported a cache write count; zero means the bucket was never observed. */
  readonly cacheWriteMeasurementCount: number
  /** False when some usage-bearing message reported no complete cache breakdown, so the hit rate is only a sample. */
  readonly cacheCoverageComplete: boolean
  /** Cache hit rate in [0, 1]; null when no observable cache tokens exist. */
  readonly cacheHitRate: number | null
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly noCacheTokens: number
  /** Token-weighted aggregate generation throughput (tok/s); null when unmeasured. */
  readonly tokensPerSecond: number | null
  readonly measuredOutputTokens: number
  readonly generationDurationMs: number
  /** Mean time to first token across measured invocations (ms); null when unmeasured. */
  readonly avgTimeFirstTokenMs: number | null
  /** Most recent measured invocation's time to first token (ms); null when unmeasured. */
  readonly latestTimeFirstTokenMs: number | null
  /** Number of invocations with a measured time to first token. */
  readonly ttftInvocationCount: number
}

export const EMPTY_AGENT_SESSION_STATS: AgentSessionStats = {
  invocationCount: 0,
  turnCount: 0,
  toolStepCount: 0,
  totalInputTokens: null,
  totalOutputTokens: null,
  inputMeasurementCount: 0,
  outputMeasurementCount: 0,
  usageMessageCount: 0,
  cacheCoveredMessageCount: 0,
  cacheReadMeasurementCount: 0,
  cacheWriteMeasurementCount: 0,
  cacheCoverageComplete: false,
  cacheHitRate: null,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  noCacheTokens: 0,
  tokensPerSecond: null,
  measuredOutputTokens: 0,
  generationDurationMs: 0,
  avgTimeFirstTokenMs: null,
  latestTimeFirstTokenMs: null,
  ttftInvocationCount: 0
}

export function hasAgentSessionStats(stats: AgentSessionStats | null | undefined): boolean {
  if (!stats) return false
  return (
    typeof stats.cacheHitRate === 'number' ||
    typeof stats.tokensPerSecond === 'number' ||
    typeof stats.avgTimeFirstTokenMs === 'number'
  )
}
