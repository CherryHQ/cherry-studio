import type { AbortSignalLike } from '../shared'

declare const HOST_OPERATION: unique symbol
declare const HOST_CONTRACT: unique symbol

/**
 * Single-source-of-truth declaration of one callable host operation.
 * Client facades, host handlers, and typed transports derive their
 * path, input, output, and progress types from the same contract.
 */
export interface HostOperation<TInput = void, TOutput = void, TProgress = never> {
  readonly [HOST_OPERATION]: {
    readonly input: (value: TInput) => void
    readonly output: TOutput
    readonly progress: TProgress
  }
}

export type AnyHostOperation = HostOperation<never, unknown, unknown>

export type HostOperationTree = {
  readonly [key: string]: AnyHostOperation | HostOperationTree
}

export type HostOperationPath<T extends HostOperationTree> = {
  [K in keyof T & string]: T[K] extends AnyHostOperation
    ? readonly [K]
    : T[K] extends HostOperationTree
      ? readonly [K, ...HostOperationPath<T[K]>]
      : never
}[keyof T & string]

export type HostOperationAt<T extends HostOperationTree, P> = P extends readonly [
  infer Head extends keyof T & string,
  ...infer Tail
]
  ? Tail extends readonly []
    ? T[Head] extends AnyHostOperation
      ? T[Head]
      : never
    : T[Head] extends HostOperationTree
      ? HostOperationAt<T[Head], Tail>
      : never
  : never

export type HostOperationInput<Op extends AnyHostOperation> = Op[typeof HOST_OPERATION]['input'] extends (
  value: infer TInput
) => void
  ? TInput
  : never
export type HostOperationOutput<Op extends AnyHostOperation> = Op[typeof HOST_OPERATION]['output']
export type HostOperationProgress<Op extends AnyHostOperation> = Op[typeof HOST_OPERATION]['progress']

export interface HostCallOptions<TProgress = never> {
  readonly signal?: AbortSignalLike
  readonly onProgress?: [TProgress] extends [never] ? never : (progress: TProgress) => void
}

export type HostOperationCallArgs<TContract extends HostOperationTree, P> = P extends unknown
  ? [
      path: P,
      input: HostOperationInput<HostOperationAt<TContract, P>>,
      options?: HostCallOptions<HostOperationProgress<HostOperationAt<TContract, P>>>
    ]
  : never

export interface HostApiTransport<TContract extends HostOperationTree> {
  readonly [HOST_CONTRACT]?: TContract
  call<P extends HostOperationPath<TContract>>(
    ...args: HostOperationCallArgs<TContract, P>
  ): Promise<HostOperationOutput<HostOperationAt<TContract, P>>>
}

export type HostOperationHandler<Op extends AnyHostOperation, TContext> = (
  input: HostOperationInput<Op>,
  context: TContext &
    ([HostOperationProgress<Op>] extends [never]
      ? {}
      : { readonly onProgress: (progress: HostOperationProgress<Op>) => void })
) => Promise<HostOperationOutput<Op>> | HostOperationOutput<Op>
