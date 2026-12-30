import type {
  AvailableCommand,
  ClientConnection,
  InitializeResponse,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  SessionNotification,
  SessionUpdate
} from '@agentclientprotocol/sdk'

import type { RuntimeAccountResult, RuntimeCommand, SubscriptionUsageResult } from '@cherrystudio/agent-runtime'
import type {
  CompactThread,
  OperationResult,
  ThreadInput,
  RuntimeEffortControl,
  RuntimeModelOption,
  ThreadContextUsage
} from '@cherrystudio/agent-runtime'
import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'

import type { AcpForkCapabilities } from './client'
import type { AcpPermissionOption, AcpPermissionOptionDetails, AcpPermissionRequest } from './permissions'
import type { AcpLaunch } from './profile'
import type { AcpToolCallState } from './tools'
import type { AcpInputDraft } from './types'
import type { AcpTurnUsage } from './usage'

interface AcpPermissionQuestion {
  text: string
  allowCustomAnswer?: boolean
  options: { id?: string; label: string }[]
  optionIdFor(answer: string): string | undefined
}

export type AcpSubscriptionUsageReader = (
  agent: Pick<ClientConnection['agent'], 'request'>,
  response: InitializeResponse,
  target: { readonly env: Readonly<Record<string, string>>; readonly model?: string }
) => Promise<SubscriptionUsageResult>

export type AcpAccountReader = (
  agent: Pick<ClientConnection['agent'], 'request'>,
  response: InitializeResponse,
  launch: AcpLaunch
) => Promise<RuntimeAccountResult>

export type AcpModelCatalogReader = (
  agent: Pick<ClientConnection['agent'], 'request'>,
  response?: InitializeResponse
) => Promise<{ models: RuntimeModelOption[]; activeModel?: { id: string } } | undefined>

export type AcpNativeTurn =
  | { state: 'started'; sessionId: string; id: string }
  | { state: 'finished'; sessionId: string; id: string; error?: string; cancelled?: true; usage?: AcpTurnUsage }

export interface AcpBackgroundTask {
  readonly id: string
  readonly type: string
  readonly description: string
  readonly toolCallId?: string
  readonly outputFile?: string
}

export interface AcpPostSettleContinuationOptions {
  readonly usageQuietMs?: number
  readonly idleQuietMs?: number
}

export interface AcpHarnessSession {
  describeCommand?(
    command: AvailableCommand
  ):
    | Partial<Pick<RuntimeCommand, 'skill' | 'aliases' | 'description' | 'argsAsMessage' | 'submitAsMessage'>>
    | undefined
  readonly steer?: ThreadInput<AcpInputDraft>['steer']
  /** True when a concurrent `session/prompt` steers the active turn and supersedes the prior prompt. */
  readonly steersWithPrompt?: boolean
  readonly compact?: CompactThread
  observeUpdate?(update: SessionUpdate): void
  observeChildUpdate?(update: SessionUpdate, sessionId: string): void
  resetTurnForkMeta?(): void
  readTurnForkMeta?(): Record<string, unknown> | undefined
  cancelSubagent?(childSessionId: string): Promise<boolean>
  readonly promptMeta?: PromptRequest['_meta']
  readonly postSettleContinuation?: boolean | AcpPostSettleContinuationOptions
  readonly legacyEffort?: {
    read(): RuntimeEffortControl | undefined
    set(value: string): Promise<void>
  }
  predictPrompt?(signal: AbortSignal): Promise<string>
  inspectContextUsage?(): Promise<OperationResult<ThreadContextUsage>>
  contextAfterPrompt?(response: PromptResponse, revision: string): ThreadContextUsage | undefined
  consumeAssistantText?(text: string): boolean
  close?(): void
}

export interface AcpHarnessAdapter {
  readonly preferredRestore?: 'load'
  readonly hostMutations?: 'disabled'
  /** A temporary rejection can be followed by a new prompt after the active turn settles. */
  readonly denialFollowUp?: boolean
  isMissingSessionError?(error: { readonly code?: unknown; readonly message: string }, sessionId: string): boolean
  /** True when the harness advertises a vendor-specific turn-bounded fork extension in `forkCapabilities.meta`. */
  supportsTurnFork?(forkCapabilities: AcpForkCapabilities): boolean
  /** Return a rejection reason if vendor-specific fork `_meta` is unsupported by the negotiated capabilities. */
  validateForkRequest?(
    forkCapabilities: AcpForkCapabilities,
    meta: Record<string, unknown> | null | undefined
  ): string | undefined
  permissionQuestion?(request: AcpPermissionRequest): AcpPermissionQuestion | undefined
  describePermissionOption?(option: AcpPermissionOption): AcpPermissionOptionDetails
  /** Nonstandard tool fields must be mapped before the SDK strips unknown keys. */
  readonly toolFields?: { readonly input?: string; readonly output?: string }
  projectToolCall?(tool: AcpToolCallState, output?: unknown): CanonicalToolCall | undefined
  registerRequests?(
    onRequest: <P, R>(
      method: string,
      schema: { parse(value: unknown): P },
      handle: (params: P, signal: AbortSignal) => Promise<R>
    ) => void
  ): void
  registerProtocol?(host: {
    onNotification<T>(method: string, schema: { parse(params: unknown): T }, handle: (params: T) => void): void
    onSessionUpdate<T>(kind: string, schema: { parse(params: unknown): T }, handle: (params: T) => void): void
    nativeTurn(event: AcpNativeTurn): void
    backgroundTasks(sessionId: string, tasks: readonly AcpBackgroundTask[]): void
    emitUpdate(notification: SessionNotification): void
  }): (sessionId: string) => {
    readonly metadata?: NonNullable<PromptRequest['_meta']>
    read(response: PromptResponse): AcpTurnUsage | undefined
    release(): void
  }
  readonly setupUpdate?: 'agent_message_chunk'
  bind?(input: {
    readonly agent: Pick<ClientConnection['agent'], 'request'>
    readonly agentInfo?: InitializeResponse['agentInfo']
    readonly agentCapabilities: InitializeResponse['agentCapabilities']
    readonly forkCapabilities?: AcpForkCapabilities
    readonly initializeMetadata?: InitializeResponse['_meta']
    readonly sessionId: string
    readonly cwd?: string
    readonly newSessionMetadata?: NewSessionResponse['_meta']
    readonly legacyModelState?: unknown
    readonly emitUpdate?: (notification: SessionNotification) => void
    readonly nativeTurn?: (event: AcpNativeTurn) => void
    readonly backgroundTasks?: (tasks: readonly AcpBackgroundTask[]) => void
    currentModel(): string | undefined
  }): AcpHarnessSession
}
