import PQueue from 'p-queue'

import { application } from '@application'
import type { ModelTask } from '@cherrystudio/provider-registry'
import { BaseService, DependsOn } from '@main/core/lifecycle'
import type {
  UtilityProcessClient,
  UtilityProcessContract,
  UtilityProcessDefinition,
  UtilityProcessRequestOptions,
  UtilityProcessStreamOptions,
  UtilityProcessStreams,
  UtilityProcessStream
} from '@main/core/utilityProcess/types'
import { UtilityProcessError, isUtilityProcessError } from '@main/core/utilityProcess/UtilityProcessError'
import { t } from '@main/i18n'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

import { localModelStorageService } from '../installation/LocalModelStorageService'
import { getBuiltinBundle } from '../installation/modelBundles'
import { runtimeArtifactManager } from '../installation/RuntimeArtifactManager'
import { requiredArtifacts } from './modelRuntime'

/**
 * Shared host for local inference utility processes. Each task gets its own process,
 * so stopping or removing one model cannot reject another task's in-flight request.
 *
 * Process spawning, cancellation, idle release and maintenance barriers belong to
 * `core/utilityProcess`. This layer serializes native inference calls, checks platform
 * support and restarts a process when its hardware profile becomes stale.
 */
// Inherited by the concrete services; a subclass declaring its own @DependsOn would replace it.
@DependsOn(['UtilityProcessManager'])
export abstract class InferenceServiceBase<Contract extends UtilityProcessContract> extends BaseService {
  private readonly queue = new PQueue({ concurrency: 1 })
  private readonly parallelRequests = new Set<Promise<unknown>>()
  private shutdown = new AbortController()
  protected residentModelId: LocalModelBundleId | null = null
  private readonly removingModels = new Set<LocalModelBundleId>()
  private readonly modelGenerations = new Map<LocalModelBundleId, number>()
  private launchedProfileId: string | null = null

  protected constructor(
    private readonly definition: UtilityProcessDefinition<Contract, unknown> & {
      resolveRuntimeProfile?: (modelId: LocalModelBundleId) => { id: string }
    },
    private readonly task: ModelTask
  ) {
    super()
  }

  protected onInit(): void {
    application.get('UtilityProcessManager').register(this.definition)
    if (this.shutdown.signal.aborted) this.shutdown = new AbortController()
  }

  protected async onStop(): Promise<void> {
    this.shutdown.abort(
      new UtilityProcessError('PROCESS_BLOCKED', 'Local inference service is stopping', {
        processId: this.definition.id
      })
    )
    await this.terminate()
  }

  protected onWorkerStopped(): void {}

  protected get client(): UtilityProcessClient<Contract> {
    return application.get('UtilityProcessManager').client(this.definition)
  }

  protected async run<M extends keyof Contract['methods'] & string>(
    modelId: LocalModelBundleId,
    method: M,
    prepareInput: () => Contract['methods'][M]['input'],
    options: UtilityProcessRequestOptions<Contract['methods'][M]['event']> & {
      parallel?: boolean
      priority?: number
    } = {}
  ): Promise<Contract['methods'][M]['output']> {
    const { parallel, priority, ...requestOptions } = options
    // Only llama-server supports independent sequences. Keep admission and replacements serialized.
    const { result } = await this.enqueue(
      modelId,
      options.signal,
      async () => {
        const result = this.request(method, prepareInput(), requestOptions)
        if (!parallel) await result
        else {
          this.parallelRequests.add(result)
          const done = () => this.parallelRequests.delete(result)
          void result.then(done, done)
        }
        return { result }
      },
      priority
    )
    return result
  }

  protected openStream<M extends keyof UtilityProcessStreams<Contract> & string>(
    modelId: LocalModelBundleId,
    method: M,
    prepareInput: () => UtilityProcessStreams<Contract>[M]['request'],
    options: UtilityProcessStreamOptions
  ): Promise<
    UtilityProcessStream<
      UtilityProcessStreams<Contract>[M]['input'],
      UtilityProcessStreams<Contract>[M]['output'],
      UtilityProcessStreams<Contract>[M]['result']
    >
  > {
    return new Promise((resolve, reject) => {
      const aborted = () => reject(options.signal?.reason)
      options.signal?.addEventListener('abort', aborted, { once: true })
      void this.enqueue(modelId, options.signal, async () => {
        const stream = await this.client.openStream(method, prepareInput(), options)
        resolve(stream)
        await stream.closed
      })
        .catch(reject)
        .finally(() => options.signal?.removeEventListener('abort', aborted))
    })
  }

  protected inferenceBundle(modelId: LocalModelBundleId) {
    if (this.task !== 'llm') return getBuiltinBundle(modelId)
    const installation = localModelStorageService.getInstallation(modelId)
    if (!installation) throw new Error(t('local_model.errors.chat_not_downloaded'))
    return installation.bundle
  }

  private async enqueue<T>(
    modelId: LocalModelBundleId,
    signal: AbortSignal | undefined,
    operation: () => Promise<T>,
    priority = 0
  ): Promise<T> {
    const bundle = this.inferenceBundle(modelId)
    const unsupportedArtifact = requiredArtifacts(bundle.runtime).find((id) => !runtimeArtifactManager.isSupported(id))
    if (unsupportedArtifact) {
      throw new Error(
        `Local ${this.task} inference is not supported on this platform: ${unsupportedArtifact} is unavailable.`
      )
    }
    this.assertModelAvailable(modelId)
    const generation = this.modelGenerations.get(modelId) ?? 0
    // Queued work must not relaunch a worker after shutdown, even if the service restarts.
    const dispatchSignal = signal ? AbortSignal.any([signal, this.shutdown.signal]) : this.shutdown.signal
    dispatchSignal.throwIfAborted()
    // PQueue adds void only for its own signal cancellation; this queue handles cancellation inside the task.
    return (await this.queue.add(
      async () => {
        dispatchSignal.throwIfAborted()
        this.assertModelAvailable(modelId, generation)
        const profile = await this.runtimeProfileId(modelId)
        dispatchSignal.throwIfAborted()
        this.assertModelAvailable(modelId, generation)
        if (this.residentModelId !== null && (this.residentModelId !== modelId || this.launchedProfileId !== profile)) {
          await Promise.allSettled(this.parallelRequests)
          dispatchSignal.throwIfAborted()
          this.assertModelAvailable(modelId, generation)
          await this.terminate()
        }
        dispatchSignal.throwIfAborted()
        this.assertModelAvailable(modelId, generation)
        this.launchedProfileId = profile
        this.residentModelId = modelId
        return operation()
      },
      { priority }
    )) as T
  }

  private async request<M extends keyof Contract['methods'] & string>(
    method: M,
    input: Contract['methods'][M]['input'],
    options: UtilityProcessRequestOptions<Contract['methods'][M]['event']>
  ): Promise<Contract['methods'][M]['output']> {
    try {
      return await this.client.request(method, input, options)
    } catch (error) {
      if (isUtilityProcessError(error, 'PROCESS_REMOTE_ERROR') && error.cause instanceof Error) throw error.cause
      throw error
    }
  }

  protected runtimeProfileId(modelId: LocalModelBundleId): string | null | Promise<string | null> {
    return this.definition.resolveRuntimeProfile?.(modelId).id ?? null
  }

  /** Release an obsolete allocation before refreshing recommendations. Never interrupt an active turn. */
  async releaseStaleModel(modelId: LocalModelBundleId): Promise<void> {
    if (this.residentModelId !== modelId || this.queue.pending || this.parallelRequests.size) return
    await this.queue.add(async () => {
      if (
        this.residentModelId === modelId &&
        !this.parallelRequests.size &&
        this.launchedProfileId !== (await this.runtimeProfileId(modelId))
      ) {
        await this.terminate()
      }
    })
  }

  async terminate(): Promise<void> {
    await this.client.stop()
    this.residentModelId = null
    this.onWorkerStopped()
  }

  /** Keep the installed manifest authoritative until the last reader has left the old release. */
  async replaceModelThen(modelId: LocalModelBundleId, signal: AbortSignal, commit: () => Promise<void>): Promise<void> {
    signal.throwIfAborted()
    const pending = Promise.withResolvers<void>()
    const cancel = () => pending.reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    void this.queue
      .add(async () => {
        // Cancellation may skip a queued replacement, but must not detach a commit in progress.
        signal.removeEventListener('abort', cancel)
        signal.throwIfAborted()
        if (this.residentModelId === modelId) {
          await Promise.allSettled(this.parallelRequests)
          signal.throwIfAborted()
          await this.terminate()
        }
        signal.throwIfAborted()
        await commit()
      })
      .then(() => pending.resolve(), pending.reject)
    return pending.promise
  }

  private assertModelAvailable(
    modelId: LocalModelBundleId,
    generation = this.modelGenerations.get(modelId) ?? 0
  ): void {
    if (this.removingModels.has(modelId) || generation !== (this.modelGenerations.get(modelId) ?? 0)) {
      throw new UtilityProcessError('PROCESS_BLOCKED', 'The selected model is being removed', {
        processId: this.definition.id
      })
    }
  }

  async removeModelThen<T>(modelId: LocalModelBundleId, after: () => Promise<T>): Promise<T> {
    this.assertModelAvailable(modelId)
    this.removingModels.add(modelId)
    this.modelGenerations.set(modelId, (this.modelGenerations.get(modelId) ?? 0) + 1)
    try {
      if (this.residentModelId === modelId) {
        return await this.client.withStopped(async () => {
          this.residentModelId = null
          this.onWorkerStopped()
          return after()
        })
      }
      return await after()
    } finally {
      this.removingModels.delete(modelId)
    }
  }
}
