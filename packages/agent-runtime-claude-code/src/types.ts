import type {
  Options,
  Query,
  SDKAssistantMessage,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKUserMessage,
  SessionMessage,
  Settings,
  WarmQuery
} from '@anthropic-ai/claude-agent-sdk'

import type {
  AgentRuntime,
  PlacementRequest,
  LookupInput,
  BackendId,
  ThreadInput,
  RuntimeCapabilities,
  RuntimeMessage,
  InputId,
  Observation,
  ObservationPayload,
  OperationResult,
  RuntimeCommand,
  RuntimeCommandInvocation,
  SubmitResult,
  Subagent,
  Thread,
  ThreadHandle,
  ThreadSnapshot
} from '@cherrystudio/agent-runtime'

import type { ClaudeControl } from './control'

export type ClaudeSessionOptions = Omit<
  Options,
  | 'continue'
  | 'resume'
  | 'resumeSessionAt'
  | 'resumeDropsTurn'
  | 'forkSession'
  | 'sessionStore'
  | 'persistSession'
  | 'includePartialMessages'
  | 'forwardSubagentText'
> & { cwd: string }

export interface ClaudeCodeRuntimeOptions {
  readonly placement?: PlacementRequest
  readonly backendId: BackendId
  readonly configDir: string
  readonly capabilities?: RuntimeCapabilities
  /** Authoritative capacity supplied for an externally routed model. */
  readonly contextWindow?: { readonly model: string; readonly tokens: number; readonly outputReservation?: number }
  /** Resolve the configuration of this exact saved root, without starting execution. */
  readonly load?: (root: Thread) => Promise<ClaudeSessionOptions | undefined>
  readonly onError?: (error: unknown) => void
}

/** Native SDK stream event omitted from the pinned SDKMessage declaration. */
export interface ClaudeCommandLifecycle {
  readonly type: 'command_lifecycle'
  readonly command_uuid: string
  readonly state: 'queued' | 'started' | 'completed' | 'cancelled' | 'discarded' | 'refused'
  readonly uuid: string
  readonly session_id: string
}

export type ClaudeNativeMessage = (
  | { readonly source: 'live'; readonly message: SDKMessage | ClaudeCommandLifecycle }
  | { readonly source: 'archive'; readonly message: SessionMessage }
) & {
  /** Validated native rejection identity; never inferred from assistant text. */
  readonly isApiErrorMessage?: true
}

export interface ClaudeInvocation {
  readonly responseId: SDKAssistantMessage['message']['id']
  readonly model?: SDKAssistantMessage['message']['model']
  readonly usage?:
    | SDKAssistantMessage['message']['usage']
    | Extract<SDKPartialAssistantMessage['event'], { type: 'message_delta' }>['usage']
  readonly metrics?: {
    readonly timeFirstTokenMs?: number
    readonly timeCompletionMs?: number
    readonly timeThinkingMs?: number
  }
}

export interface ClaudeObservation {
  readonly controls?: readonly ClaudeControl[]
  readonly state?: {
    readonly aborted: boolean
  }
  /** Completed native invocations not yet delivered to this observation; absent from its baseline. */
  readonly invocations?: readonly ClaudeInvocation[]
  /** Sources produced by native execution, retained through observer recovery. */
  readonly live?: readonly string[]
  /** Provisional-to-committed source aliases retained after their update batch is folded. */
  readonly replaces?: Readonly<Record<string, string>>
  /** Full mapping on baseline/recovery or a binding change; omission retains the last mapping. */
  readonly legacy?: Readonly<Record<string, { messageId: string; parts: number[] }>>
  /** Captured at the same revision when the observer requests display recovery. */
  readonly recovery?: ThreadSnapshot
  readonly events: readonly ObservationPayload[]
  /** Native payload captured with this batch, never looked up at delivery time. */
  readonly native: readonly ClaudeNativeMessage[]
  /** Native UUID tombstones, including sources no longer present in a snapshot. */
  readonly retracted: readonly string[]
}

export type ClaudeObservationSink = (batch: ClaudeObservation) => void | Promise<void>

export interface ClaudeArchive {
  readonly content: readonly RuntimeMessage[]
  /** Native message UUID to its earlier live source when their identities differ. */
  readonly aliases?: Readonly<Record<string, string>>
  readonly legacy: Readonly<Record<string, { messageId: string; parts: number[] }>>
  /** Explicit native retractions; absence from the selected view is not a deletion. */
  readonly retracted: readonly string[]
}

export interface ClaudeLoadedSettings {
  readonly effective: Settings
  /** Each settings tier that contributed, low to high precedence, e.g. `policySettings` or `flagSettings`. */
  readonly sources: readonly { readonly source: string; readonly settings: Settings }[]
}

export interface ClaudeInput {
  readonly inputId: InputId
  readonly content: SDKUserMessage['message']['content']
}
export interface ClaudeThreadHandle extends ThreadHandle {
  readonly claude: {
    state(): { readonly active: boolean }
    relation(): Subagent | undefined
    openChild(
      toolCallId: string,
      signal?: AbortSignal
    ): Promise<
      OperationResult<{
        readonly relation: Subagent & { readonly child: Thread }
        readonly handle: ClaudeThreadHandle
      }>
    >
    readonly sessionId: string
    /** Start the native connection without submitting input; a warm handoff transfers sole ownership. */
    start(warm?: { query: WarmQuery; exited: Promise<void> }): OperationResult<void>
    supportedCommands(refresh?: boolean): Promise<OperationResult<RuntimeCommand[]>>
    executeCommand?(command: RuntimeCommandInvocation): Promise<SubmitResult>
    supportedModels(): Promise<OperationResult<Awaited<ReturnType<Query['supportedModels']>>>>
    setEffort(effort: NonNullable<Options['effort']> | null): Promise<OperationResult<void>>
    setPermissionMode(mode: Parameters<Query['setPermissionMode']>[0]): Promise<OperationResult<void>>
    /** The settings the running CLI loaded, as its `get_settings` control request reports them. */
    settings(): Promise<OperationResult<ClaudeLoadedSettings>>
    readonly input?: ThreadInput<ClaudeInput>
    observe(
      sink: ClaudeObservationSink,
      needsRecovery?: (batch: ClaudeObservation) => boolean
    ): Promise<OperationResult<Observation>>
    /** Without refresh, reads already observed committed sources without producing new observation events. */
    archive(options?: { readonly refresh: boolean }): Promise<OperationResult<ClaudeArchive>>
    stopTask(taskId: string): Promise<OperationResult<void>>
  }
}

export interface ClaudeCodeRuntime extends AgentRuntime<
  ClaudeSessionOptions,
  ClaudeSessionOptions,
  ClaudeThreadHandle
> {
  readonly capabilities: RuntimeCapabilities
  readonly lookupInput: LookupInput
  /** Join admitted native input and background work without closing the owner. */
  settled(): Promise<void>
  create(options: ClaudeSessionOptions): Promise<OperationResult<ClaudeThreadHandle>>
  open(thread: Thread, options?: ClaudeSessionOptions): Promise<OperationResult<ClaudeThreadHandle>>
}
