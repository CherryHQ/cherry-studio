import { application } from '@application'
import { Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { isUtilityProcessError } from '@main/core/utilityProcess/UtilityProcessError'
import { LOCAL_REDACTION_BUNDLE_ID, type LocalModelBundleId } from '@shared/data/presets/localModel'

import { localModelStorageService } from '../../installation/LocalModelStorageService'
import { LOCAL_MODEL_BUNDLES } from '../../installation/modelBundles'
import { runtimeReady } from '../../installation/modelResources'
import { type RedactionInferenceContract, redactionInferenceProcess } from '../../runtime/inferenceProcess'
import { InferenceServiceBase } from '../../runtime/InferenceServiceBase'
import type { RedactionDetectResult } from './protocol'

const DEFAULT_TIMEOUT_MS = 150
const MIN_HARD_KILL_TIMEOUT_MS = 3_000
const WARMUP_TIMEOUT_MS = 10_000
const WORKER_BUDGET_MARGIN_MS = 20
const CIRCUIT_FAILURE_THRESHOLD = 3
const CIRCUIT_COOLDOWN_MS = 30_000

class RedactionInferenceUnavailableError extends Error {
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
  private hostCircuitOpen = false
  private warmupPromise: Promise<void> | null = null

  constructor() {
    super(redactionInferenceProcess, 'redaction')
  }

  protected onReady(): void {
    const preferences = application.get('PreferenceService')
    const maybeWarmup = () => {
      const settings = preferences.get('feature.redaction.settings')
      if (settings?.enabled && settings.layers?.localModel && this.isModelReady()) {
        void this.warmup()
      }
    }
    maybeWarmup()
    this.registerDisposable(preferences.subscribeChange('feature.redaction.settings', maybeWarmup))
  }

  async warmup(): Promise<void> {
    if (this.hostCircuitOpen || this.isCircuitOpen() || !this.isModelReady()) return
    if (this.warmupPromise) return this.warmupPromise
    const promise = this.run(
      LOCAL_REDACTION_BUNDLE_ID,
      'detect',
      () => ({ modelDir: this.resolveModelDir(), texts: [] }),
      { signal: AbortSignal.timeout(WARMUP_TIMEOUT_MS) }
    )
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        this.warmupPromise = null
      })
    this.warmupPromise = promise
    return promise
  }

  isModelReady(): boolean {
    return application.get('LocalModelService').isDefaultModelReady('redaction')
  }

  override async removeModelThen<T>(modelId: LocalModelBundleId, after: () => Promise<T>): Promise<T> {
    const result = await super.removeModelThen(modelId, after)
    // Successful removal is the explicit remediation before reinstall. Normal stops must preserve host failures.
    if (modelId === LOCAL_REDACTION_BUNDLE_ID) {
      await this.client.stop({ resetFailures: true })
      this.hostCircuitOpen = false
      this.recordSuccess()
    }
    return result
  }

  private isCircuitOpen(now = Date.now()): boolean {
    if (this.circuitOpenUntil === 0) return false
    if (now >= this.circuitOpenUntil) {
      this.circuitOpenUntil = 0
      return false
    }
    return true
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
    options: { timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<RedactionDetectResult> {
    if (texts.length === 0) return { entitiesByText: [], skippedIndices: [], timedOut: false }
    if (this.hostCircuitOpen) throw this.hostUnavailable()
    if (this.isCircuitOpen()) {
      throw new RedactionInferenceUnavailableError('circuit_open', 'Local redaction model circuit breaker is open')
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const budgetMs =
      timeoutMs > WORKER_BUDGET_MARGIN_MS + 5
        ? timeoutMs - WORKER_BUDGET_MARGIN_MS
        : Math.max(1, Math.floor(timeoutMs * 0.8))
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
      () => ({ modelDir: this.resolveModelDir(), texts, budgetMs }),
      { signal: hardSignal }
    )

    // Only the caller-visible outcome counts. A late worker result must not reset the circuit.
    try {
      const result = await Promise.race([runPromise, deadlinePromise])
      this.recordSuccess()
      return {
        entitiesByText: result.entitiesByText,
        skippedIndices: result.skippedIndices ?? [],
        timedOut: result.timedOut ?? false
      }
    } catch (error) {
      if (isUtilityProcessError(error) && (error.code === 'PROCESS_CIRCUIT_OPEN' || error.circuitOpen)) {
        this.hostCircuitOpen = true
        throw this.hostUnavailable()
      }
      this.recordFailure()
      if (error instanceof RedactionInferenceUnavailableError) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new RedactionInferenceUnavailableError('error', message)
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private hostUnavailable(): RedactionInferenceUnavailableError {
    return new RedactionInferenceUnavailableError(
      'circuit_open',
      'Local redaction worker unavailable. Remove and reinstall the model.'
    )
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
