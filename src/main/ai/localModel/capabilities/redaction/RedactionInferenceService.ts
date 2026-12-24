import { Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { LOCAL_REDACTION_BUNDLE_ID } from '@shared/data/presets/localModel'

import { localModelStorageService } from '../../installation/LocalModelStorageService'
import { LOCAL_MODEL_BUNDLES } from '../../installation/modelBundles'
import { runtimeReady } from '../../installation/modelResources'
import { type RedactionInferenceContract, redactionInferenceProcess } from '../../runtime/inferenceProcess'
import { InferenceServiceBase } from '../../runtime/InferenceServiceBase'
import type { RedactionNerEntity } from './protocol'

const DEFAULT_TIMEOUT_MS = 150
const MIN_HARD_KILL_TIMEOUT_MS = 3_000
const CIRCUIT_FAILURE_THRESHOLD = 3
const CIRCUIT_COOLDOWN_MS = 30_000

export class RedactionInferenceUnavailableError extends Error {
  constructor(
    public readonly reason: 'circuit_open' | 'timeout' | 'not_ready' | 'error',
    message: string
  ) {
    super(message)
    this.name = 'RedactionInferenceUnavailableError'
  }
}

/**
 * Local ONNX NER inference (AstrLink Guard INT8) in its own utility process.
 * Protects the main chat path with a caller-side latency deadline (150 ms default)
 * and a consecutive-failure circuit breaker.
 */
@Injectable('RedactionInferenceService')
@ServicePhase(Phase.WhenReady)
export class RedactionInferenceService extends InferenceServiceBase<RedactionInferenceContract> {
  private consecutiveFailures = 0
  private circuitOpenUntil = 0

  constructor() {
    super(redactionInferenceProcess, 'redaction')
  }

  isModelReady(): boolean {
    const bundle = LOCAL_MODEL_BUNDLES[LOCAL_REDACTION_BUNDLE_ID]
    const modelDir = localModelStorageService.resolveInstalledDir(bundle)
    return Boolean(modelDir && runtimeReady(bundle))
  }

  isCircuitOpen(now = Date.now()): boolean {
    if (this.circuitOpenUntil === 0) return false
    if (now >= this.circuitOpenUntil) {
      this.circuitOpenUntil = 0
      return false
    }
    return true
  }

  resetCircuit(): void {
    this.consecutiveFailures = 0
    this.circuitOpenUntil = 0
  }

  private recordFailure(now = Date.now()): void {
    this.consecutiveFailures += 1
    if (this.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
      this.circuitOpenUntil = now + CIRCUIT_COOLDOWN_MS
    }
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0
    this.circuitOpenUntil = 0
  }

  /**
   * Detects candidate sensitive entities off the main thread.
   *
   * Note: caller `timeoutMs` races only the returned promise so a cold-start load can
   * finish warming up in the child process without being killed by `cancellation: 'terminate'`.
   * A separate hard abort signal terminates genuinely wedged workers.
   */
  async detectEntities(
    texts: string[],
    options: { timeoutMs?: number; signal?: AbortSignal; minScore?: number; maxWindows?: number } = {}
  ): Promise<RedactionNerEntity[][]> {
    if (texts.length === 0) return []
    if (this.isCircuitOpen()) {
      throw new RedactionInferenceUnavailableError('circuit_open', 'Local redaction model circuit breaker is open')
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const hardTimeoutMs = Math.max(timeoutMs * 10, MIN_HARD_KILL_TIMEOUT_MS)
    const hardSignal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(hardTimeoutMs)])
      : AbortSignal.timeout(hardTimeoutMs)

    let timer: ReturnType<typeof setTimeout> | undefined
    const deadlinePromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new RedactionInferenceUnavailableError('timeout', `Local redaction inference timed out (${timeoutMs}ms)`)
        )
      }, timeoutMs)
    })

    const runPromise = this.run(
      LOCAL_REDACTION_BUNDLE_ID,
      'detect',
      () => ({
        modelDir: this.resolveModelDir(),
        texts,
        minScore: options.minScore,
        maxWindows: options.maxWindows
      }),
      { signal: hardSignal }
    )
    // Avoid unhandled rejection if the caller already timed out before the worker settles.
    runPromise.then(
      () => this.recordSuccess(),
      () => {}
    )

    try {
      const result = await Promise.race([runPromise, deadlinePromise])
      this.recordSuccess()
      return result.entitiesByText
    } catch (error) {
      this.recordFailure()
      if (error instanceof RedactionInferenceUnavailableError) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new RedactionInferenceUnavailableError('error', message)
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /** Best-effort background warmup; never throws. */
  warmup(): void {
    if (!this.isModelReady() || this.isCircuitOpen()) return
    void this.detectEntities(['warmup'], { timeoutMs: MIN_HARD_KILL_TIMEOUT_MS }).catch(() => {})
  }

  private resolveModelDir(): string {
    const bundle = LOCAL_MODEL_BUNDLES[LOCAL_REDACTION_BUNDLE_ID]
    const modelDir = localModelStorageService.resolveInstalledDir(bundle)
    if (!modelDir || !runtimeReady(bundle)) {
      throw new RedactionInferenceUnavailableError('not_ready', 'Local redaction model is not fully downloaded')
    }
    return modelDir
  }
}
