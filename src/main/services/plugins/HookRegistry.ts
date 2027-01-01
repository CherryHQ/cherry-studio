import { randomUUID } from 'node:crypto'

import {
  type Disposable,
  type HookOnErrorMode,
  PluginError,
  PluginErrorCode,
  toDisposable
} from '@cherrystudio/plugin-sdk'
import type { CallContext, HookMode, HookToken, HookHandler, PolicyHookDecision } from '@cherrystudio/plugin-sdk/server'

interface RegisteredHookEntry {
  readonly onError: HookOnErrorMode
  readonly pluginId: string
  readonly generation: number
  readonly handler: HookHandler<any, any>
}

export class HookRegistry {
  private readonly handlers = new Map<string, RegisteredHookEntry[]>()

  constructor(
    private readonly activeSignal: (pluginId: string, generation: number, hookId: string) => AbortSignal | undefined
  ) {}

  private entries(id: string) {
    return (this.handlers.get(id) ?? []).flatMap((entry) => {
      const { pluginId, generation } = entry
      const signal = this.activeSignal(pluginId, generation, id)
      if (!signal) return []
      const context: CallContext = { pluginId, generation, signal, requestId: randomUUID() }
      const isCurrent = () =>
        !signal.aborted && this.handlers.get(id)?.includes(entry) && !!this.activeSignal(pluginId, generation, id)
      return [{ ...entry, context, isCurrent }]
    })
  }

  private handleFailure(entry: RegisteredHookEntry, cause: unknown): void {
    if (entry.onError === 'deny')
      throw new PluginError(
        PluginErrorCode.PERMISSION_DENIED,
        `Plugin "${entry.pluginId}" denied the hook after an error`,
        { cause }
      )
  }

  tap<TInput, TOutput, TMode extends HookMode>(
    pluginId: string,
    generation: number,
    token: HookToken<TInput, TOutput, TMode>,
    handler: HookHandler<TInput, TOutput>,
    onError: HookOnErrorMode = token.mode === 'policy' || token.mode === 'transform' ? 'deny' : 'pass'
  ): Disposable {
    const { id } = token
    if (typeof id !== 'string' || !id.trim() || (onError !== 'pass' && onError !== 'deny')) {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid hook ID or error policy')
    }
    const entry: RegisteredHookEntry = { pluginId, generation, handler, onError }
    const list = this.handlers.get(id) ?? []
    list.push(entry)
    this.handlers.set(id, list)

    return toDisposable(() => {
      const current = this.handlers.get(id)
      if (!current) return
      const next = current.filter((item) => item !== entry)
      if (next.length > 0) this.handlers.set(id, next)
      else this.handlers.delete(id)
    })
  }

  async runObserver<TInput>(
    token: HookToken<TInput, void, 'observe'>,
    input: TInput,
    onError?: (pluginId: string, err: unknown) => void
  ): Promise<void> {
    const entries = this.entries(token.id)
    await Promise.all(
      entries.map(async (entry) => {
        try {
          await entry.handler(input, entry.context)
        } catch (err) {
          if (!entry.isCurrent()) return
          this.handleFailure(entry, err)
          onError?.(entry.pluginId, err)
        }
      })
    )
  }

  async runTransform<TInput, TOutput>(
    token: HookToken<TInput, TOutput | void, 'transform'>,
    input: TInput,
    applyPatch: (current: TInput, patch: TOutput) => TInput
  ): Promise<TInput> {
    const entries = this.entries(token.id)
    let current = input
    for (const entry of entries) {
      if (!entry.isCurrent()) continue
      try {
        const patch = (await entry.handler(current, entry.context)) as TOutput | void
        if (patch !== undefined && entry.isCurrent()) current = applyPatch(current, patch)
      } catch (error) {
        if (entry.isCurrent()) this.handleFailure(entry, error)
      }
    }
    return current
  }

  async runCollector<TInput, TItem>(
    token: HookToken<TInput, TItem | null, 'collect'>,
    input: TInput,
    onError?: (pluginId: string, err: unknown) => void,
    options?: { readonly timeoutMs?: number; readonly onTimeout?: (pluginId: string) => void }
  ): Promise<TItem[]> {
    const entries = this.entries(token.id)
    const results: { entry: (typeof entries)[number]; item: TItem }[] = []
    await Promise.all(
      entries.map(async (entry) => {
        const { context, pluginId } = entry
        const timeout = new AbortController()
        const signal = AbortSignal.any([context.signal, timeout.signal])
        const cancelled = Promise.withResolvers<null>()
        const onAbort = () => cancelled.resolve(null)
        signal.addEventListener('abort', onAbort, { once: true })
        const timer =
          options?.timeoutMs === undefined ? undefined : setTimeout(() => timeout.abort(), options.timeoutMs)
        try {
          const item = await Promise.race([entry.handler(input, { ...context, signal }), cancelled.promise])
          if (item != null && !signal.aborted) results.push({ entry, item })
        } catch (err) {
          if (!signal.aborted && entry.isCurrent()) {
            this.handleFailure(entry, err)
            onError?.(pluginId, err)
          }
        } finally {
          if (timer !== undefined) clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
        }
        if (timeout.signal.aborted && entry.isCurrent()) {
          options?.onTimeout?.(pluginId)
          this.handleFailure(entry, new Error('Hook timed out'))
        }
      })
    )
    // Earlier results can be revoked while a slower sibling is still running.
    return results.filter(({ entry }) => entry.isCurrent()).map(({ item }) => item)
  }

  async runPolicy<TInput, TPatch>(
    token: HookToken<TInput, PolicyHookDecision<TPatch>, 'policy'>,
    input: TInput
  ): Promise<PolicyHookDecision<TPatch>> {
    const entries = this.entries(token.id)
    let lastDecision: PolicyHookDecision<TPatch>
    for (const entry of entries) {
      if (!entry.isCurrent()) continue
      try {
        const decision = (await entry.handler(input, entry.context)) as PolicyHookDecision<TPatch>
        if (!decision || !entry.isCurrent()) continue
        if (decision.action === 'deny') return decision
        lastDecision = decision
      } catch {
        if (entry.onError === 'deny' && entry.isCurrent())
          return { action: 'deny', reason: `Plugin "${entry.pluginId}" denied the hook after an error` }
      }
    }
    return lastDecision
  }
}
