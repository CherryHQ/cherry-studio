import { randomUUID } from 'node:crypto'

import {
  PluginError,
  PluginErrorCode,
  type SerializedPluginError,
  type StandardSchemaV1
} from '@cherrystudio/plugin-sdk'
import type {
  AnyHostOperation,
  HostApiTransport,
  HostCallOptions,
  HostOperationAt,
  HostOperationCallArgs,
  HostOperationHandler,
  HostOperationInput,
  HostOperationOutput,
  HostOperationPath,
  HostOperationTree
} from '@cherrystudio/plugin-sdk/api'
import { call, resolveRouterProcedure, ORPCError, os } from '@cherrystudio/plugin-sdk/server'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import type { WindowId } from '@shared/ipc/types'

export type BeginHostCall = (operation: string) => () => void
export type HostCallerIdentity =
  | { readonly kind: 'plugin'; readonly pluginId: string; readonly generation: number; readonly begin?: BeginHostCall }
  | { readonly kind: 'host' }

export type HostInteractionContext =
  | { readonly kind: 'headless' }
  | { readonly kind: 'window'; readonly windowId: WindowId }

interface HostCallContext {
  readonly operation: string
  readonly caller: HostCallerIdentity
  readonly interaction: HostInteractionContext
  readonly requestId: string
  readonly signal: AbortSignal
}

export type HostDomainRouter<TContract extends HostOperationTree> = {
  readonly [K in keyof TContract]: TContract[K] extends AnyHostOperation
    ? ReturnType<typeof defineHostOperation<TContract[K]>>
    : TContract[K] extends HostOperationTree
      ? HostDomainRouter<TContract[K]>
      : never
}

export type HostApiCallResponse =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly error: SerializedPluginError }

export interface HostOperationDefinition<Op extends AnyHostOperation> {
  readonly input: StandardSchemaV1<unknown, HostOperationInput<Op>>
  readonly handler: HostOperationHandler<Op, HostCallContext>
}

export function defineHostOperation<Op extends AnyHostOperation>(definition: HostOperationDefinition<Op>) {
  type Context = Parameters<typeof definition.handler>[1]
  return os
    .$context<Context>()
    .input(definition.input)
    .handler(async ({ input, context }) => {
      if (context.signal.aborted) {
        throw new PluginError(PluginErrorCode.CANCELLED, 'Host API call was cancelled before handler execution', {
          outcome: 'not-dispatched'
        })
      }
      const end = context.caller.kind === 'plugin' ? context.caller.begin?.(context.operation) : undefined
      try {
        return await definition.handler(input, context)
      } finally {
        end?.()
      }
    })
}

function mapDataApiErrorCode(code: ErrorCode): PluginErrorCode {
  switch (code) {
    case ErrorCode.NOT_FOUND:
      return PluginErrorCode.NOT_FOUND
    case ErrorCode.VALIDATION_ERROR:
    case ErrorCode.BAD_REQUEST:
    case ErrorCode.INVALID_OPERATION:
      return PluginErrorCode.INVALID_ARGUMENT
    case ErrorCode.CONFLICT:
    case ErrorCode.CONCURRENT_MODIFICATION:
    case ErrorCode.RESOURCE_LOCKED:
      return PluginErrorCode.CONFLICT
    case ErrorCode.PERMISSION_DENIED:
    case ErrorCode.UNAUTHORIZED:
      return PluginErrorCode.PERMISSION_DENIED
    case ErrorCode.RATE_LIMIT_EXCEEDED:
      return PluginErrorCode.RATE_LIMITED
    case ErrorCode.SERVICE_UNAVAILABLE:
      return PluginErrorCode.UNAVAILABLE
    case ErrorCode.TIMEOUT:
      return PluginErrorCode.TIMEOUT
    default:
      return PluginErrorCode.INTERNAL
  }
}

function normalizeHostError(err: unknown, signal: AbortSignal): PluginError {
  if (err instanceof PluginError) return err
  if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
    return new PluginError(PluginErrorCode.CANCELLED, 'Host API call was cancelled', {
      outcome: 'unknown'
    })
  }
  if (err instanceof ORPCError) {
    const code =
      err.code === 'BAD_REQUEST' || err.code === 'INPUT_VALIDATION_FAILED' ? PluginErrorCode.INVALID_ARGUMENT : err.code
    return new PluginError(code, err.message, {
      outcome: 'response-received',
      data: err.data
    })
  }
  if (isDataApiError(err)) {
    return new PluginError(mapDataApiErrorCode(err.code), err.message, {
      outcome: 'response-received'
    })
  }
  if (err instanceof IpcError) {
    const code =
      err.code === IpcErrorCode.VALIDATION_FAILED
        ? PluginErrorCode.INVALID_ARGUMENT
        : err.code === IpcErrorCode.FORBIDDEN_SENDER
          ? PluginErrorCode.PERMISSION_DENIED
          : err.code === IpcErrorCode.ROUTE_NOT_FOUND
            ? PluginErrorCode.NOT_FOUND
            : err.code === IpcErrorCode.INTERNAL
              ? PluginErrorCode.INTERNAL
              : err.code
    return new PluginError(code, err.message, {
      outcome: 'response-received',
      ...(err.data !== undefined ? { data: err.data } : {})
    })
  }
  if (err instanceof Error) {
    return new PluginError(PluginErrorCode.INTERNAL, err.message, {
      outcome: 'response-received'
    })
  }
  return new PluginError(PluginErrorCode.INTERNAL, String(err), {
    outcome: 'response-received'
  })
}

export interface LocalHostBinding {
  readonly caller: HostCallerIdentity
  readonly interaction: HostInteractionContext
  readonly lifetime: AbortSignal
  readonly isStale?: () => boolean
}

export interface HostWireInvocation {
  readonly path: readonly string[]
  readonly input: unknown
  readonly caller: HostCallerIdentity
  readonly interaction: HostInteractionContext
  readonly signal: AbortSignal
  readonly requestId?: string
  readonly onProgress?: (progress: unknown) => void
}

export interface HostApiRuntime<TContract extends HostOperationTree> {
  invokeWire(params: HostWireInvocation): Promise<HostApiCallResponse>
  createLocalTransport(binding: LocalHostBinding): HostApiTransport<TContract>
}

export function createHostApiRuntime<TContract extends HostOperationTree>(
  router: HostDomainRouter<TContract>
): HostApiRuntime<TContract> {
  async function execute(params: HostWireInvocation): Promise<unknown> {
    const procedure = resolveRouterProcedure(router, params.path)
    if (!procedure) {
      throw new PluginError(PluginErrorCode.NOT_FOUND, `Host API method "${params.path.join('.')}" not found`, {
        outcome: 'not-dispatched'
      })
    }
    if (params.signal.aborted) {
      throw new PluginError(PluginErrorCode.CANCELLED, 'Host API call was cancelled before dispatch', {
        outcome: 'not-dispatched'
      })
    }

    let settled = false
    const onProgress = (progress: unknown) => {
      if (settled || params.signal.aborted) return
      try {
        params.onProgress?.(progress)
      } catch {
        // Isolate observer exceptions so they cannot break host execution.
      }
    }

    const context: HostCallContext & { onProgress: typeof onProgress } = {
      operation: params.path.join('.'),
      caller: params.caller,
      interaction: params.interaction,
      requestId: params.requestId ?? randomUUID(),
      signal: params.signal,
      onProgress
    }

    try {
      return await call(procedure, params.input, { context, signal: params.signal })
    } catch (err) {
      throw normalizeHostError(err, params.signal)
    } finally {
      settled = true
    }
  }

  async function invokeWire(params: HostWireInvocation): Promise<HostApiCallResponse> {
    try {
      const data = await execute(params)
      return { ok: true, data }
    } catch (err) {
      return { ok: false, error: normalizeHostError(err, params.signal).toJSON() }
    }
  }

  function createLocalTransport(binding: LocalHostBinding): HostApiTransport<TContract> {
    async function callLocal<P extends HostOperationPath<TContract>>(
      ...args: HostOperationCallArgs<TContract, P>
    ): Promise<HostOperationOutput<HostOperationAt<TContract, P>>> {
      const [path, input, options] = args as readonly [readonly string[], unknown, HostCallOptions<unknown>?]
      if (binding.isStale?.() || binding.lifetime.aborted) {
        throw new PluginError(PluginErrorCode.UNAVAILABLE, 'Plugin has been disabled', {
          outcome: 'not-dispatched'
        })
      }
      const callerSignal = options?.signal
      if (callerSignal?.aborted) {
        throw new PluginError(PluginErrorCode.CANCELLED, 'Host API call was cancelled before dispatch', {
          outcome: 'not-dispatched'
        })
      }

      if (!callerSignal || callerSignal === binding.lifetime) {
        return execute({
          ...binding,
          path,
          input,
          signal: binding.lifetime,
          onProgress: options?.onProgress
        })
      }

      const controller = new AbortController()
      const abort = () => controller.abort()
      callerSignal.addEventListener('abort', abort, { once: true })

      try {
        return await execute({
          path,
          input,
          caller: binding.caller,
          interaction: binding.interaction,
          signal: AbortSignal.any([binding.lifetime, controller.signal]),
          onProgress: options?.onProgress
        })
      } finally {
        callerSignal.removeEventListener('abort', abort)
      }
    }

    return { call: callLocal }
  }

  return { invokeWire, createLocalTransport }
}
