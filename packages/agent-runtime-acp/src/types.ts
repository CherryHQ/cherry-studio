import type {
  ClientRequestParamsByMethod,
  ClientRequestResponsesByMethod,
  CompleteElicitationNotification,
  ContentBlock,
  CreateElicitationRequest,
  CreateElicitationResponse,
  ElicitationUrlMode,
  InitializeRequest,
  InitializeResponse,
  NewSessionRequest,
  NewSessionResponse,
  PlanUpdateContent,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionUpdate,
  Stream,
  SubagentUpdate,
  ToolCallUpdate
} from '@agentclientprotocol/sdk'

import type {
  AgentRuntime,
  BackendId,
  ThreadInput,
  SubmitInput,
  InputDraft,
  InputId,
  Observation,
  ObservationPayload,
  OperationResult,
  RuntimeCapabilities,
  RuntimeCommandInvocation,
  Thread,
  ThreadHandle,
  ThreadContextUsage
} from '@cherrystudio/agent-runtime'

import type { AcpSessionControls } from './configuration'
import type { AcpHarnessAdapter, AcpHarnessSession } from './harness'
import type { AcpModelSelection } from './profile'
import type { AcpSessionEvents } from './sessionEvents'
import type { AcpTurnUsage } from './usage'

export interface AcpTransportLease {
  readonly stream: Stream
  /** Close and join the owned source, including process exit when applicable. Must support retry after failure. */
  closeAndJoin(): Promise<void>
}

export interface AcpHostContext {
  readonly thread: Thread
  readonly signal: AbortSignal
}

type HostMethod = Exclude<keyof ClientRequestParamsByMethod, 'session/request_permission'>
export type AcpHostHandler<M extends HostMethod, Context = AcpHostContext> = (
  params: ClientRequestParamsByMethod[M],
  context: Context
) => Promise<ClientRequestResponsesByMethod[M]>

export type AcpUrlElicitationParams = (ElicitationUrlMode & { mode: 'url' }) &
  Pick<CreateElicitationRequest, 'message' | '_meta'>

interface HostCallbacks<Context> {
  permission?: (params: RequestPermissionRequest, context: Context) => Promise<RequestPermissionResponse>
  readTextFile?: AcpHostHandler<'fs/read_text_file', Context>
  writeTextFile?: AcpHostHandler<'fs/write_text_file', Context>
  terminal?: {
    create: AcpHostHandler<'terminal/create', Context>
    output: AcpHostHandler<'terminal/output', Context>
    release: AcpHostHandler<'terminal/release', Context>
    waitForExit: AcpHostHandler<'terminal/wait_for_exit', Context>
    kill: AcpHostHandler<'terminal/kill', Context>
  }
  elicitation?: AcpHostHandler<'elicitation/create', Context>
  urlElicitation?: (params: AcpUrlElicitationParams, context: Context) => Promise<CreateElicitationResponse>
  elicitationComplete?: (params: CompleteElicitationNotification) => void
}

export type AcpHostCallbacks = HostCallbacks<AcpHostContext>
export type AcpClientCallbacks = HostCallbacks<Pick<AcpHostContext, 'signal'>>

export interface AcpRuntimeOptions {
  readonly backendId: BackendId
  connect(): Promise<AcpTransportLease>
  loadConfiguration?(thread: Thread): Promise<NewSessionRequest>
  readonly clientInfo?: InitializeRequest['clientInfo']
  readonly capabilities?: RuntimeCapabilities
  readonly harness?: AcpHarnessAdapter
  /** Optional synchronous incremental session event sink, or `'per-session'` to supply one per create/open call. */
  readonly events?: AcpSessionEvents | 'per-session'
  readonly denyMutation?: (sessionId: string) => Error
  readonly authCapabilities?: NonNullable<InitializeRequest['clientCapabilities']>['auth']
  readonly callbacks?: AcpHostCallbacks
  report(error: unknown): void
}

export interface AcpSessionCallOptions {
  readonly events?: AcpSessionEvents
  readonly configure?: (handle: AcpThreadHandle) => Promise<void>
}

export type AcpInputDraft = Omit<InputDraft, 'text'> & { readonly content: readonly ContentBlock[] }
export interface AcpNativeMessage {
  readonly id: string
  readonly kind: 'user_message_chunk' | 'agent_message_chunk' | 'agent_thought_chunk'
  readonly nativeId?: string
  readonly chunks: readonly Extract<SessionUpdate, { content: ContentBlock }>[]
}
export interface AcpSessionMessageState {
  readonly messageId: string
  readonly senderSessionId?: string
  readonly recipientSessionId?: string
  readonly senderMessageId?: string
  readonly recipientMessageId?: string
  readonly content: readonly ContentBlock[]
  readonly _meta?: Record<string, unknown>
}
export interface AcpSubagentState {
  readonly sessionId: string
  readonly parentSessionId?: string
  readonly title?: string
  readonly description?: string
  readonly capabilities?: SubagentUpdate['capabilities']
  readonly state?: SubagentUpdate['state']
  readonly cwd?: string
  readonly additionalDirectories?: readonly string[]
  readonly _meta?: Record<string, unknown>
  readonly messages: readonly AcpNativeMessage[]
  readonly tools: readonly ToolCallUpdate[]
  readonly plans: readonly PlanUpdateContent[]
  readonly sessionMessages: readonly AcpSessionMessageState[]
  readonly metadata: readonly SessionUpdate[]
}
export type AcpSessionConfiguration = Omit<NewSessionResponse, 'sessionId'>
export interface AcpSessionState {
  readonly configuration: AcpSessionConfiguration
  readonly turns: readonly { inputId: InputId; response: PromptResponse }[]
  readonly messages: readonly AcpNativeMessage[]
  readonly tools: readonly ToolCallUpdate[]
  readonly metadata: readonly SessionUpdate[]
  readonly plans: readonly PlanUpdateContent[]
  readonly subagents: readonly AcpSubagentState[]
  readonly sessionMessages: readonly AcpSessionMessageState[]
}
export interface AcpObservationFrame {
  readonly revision: number
  readonly event: ObservationPayload
  readonly update?: SessionUpdate
  /** Included on baseline and overflow recovery; never reconstructed from display text. */
  readonly state?: AcpSessionState
}

export interface AcpPromptOutcome {
  stopReason: PromptResponse['stopReason']
  usage?: AcpTurnUsage
  context?: ThreadContextUsage
}

export interface AcpThreadHandle extends ThreadHandle {
  readonly input: Required<Pick<ThreadInput, 'submit'>>
  readonly acp: {
    readonly submit: SubmitInput<AcpInputDraft>
    readonly model: AcpSessionControls['model']
    selectModel(modelId: string): Promise<OperationResult<void>>
    setMode(modeId: string): Promise<OperationResult<void>>
    setConfigOption(configId: string, value: string | boolean): Promise<OperationResult<void>>
    state(): AcpSessionState
    observe(sink: (frame: AcpObservationFrame) => void | Promise<void>): Promise<OperationResult<Observation>>
    runPrompt(draft: AcpInputDraft): Promise<AcpPromptOutcome>
    executeCommand(command: RuntimeCommandInvocation): Promise<AcpPromptOutcome>
    selectInitialModel(selection: AcpModelSelection & { model: string }): Promise<OperationResult<void>>
    readForkCursor?(): string | undefined
    readTurnForkMeta?(): Record<string, unknown> | undefined
    cancelSubagent(childSessionId: string): Promise<boolean>
    readonly awaitingNativeTurn: boolean
    drainNativeTurn(): void
  } & Pick<AcpHarnessSession, 'legacyEffort' | 'predictPrompt' | 'steer'>
}

export interface AcpRuntime extends AgentRuntime<NewSessionRequest, NewSessionRequest, AcpThreadHandle> {
  readonly capabilities?: RuntimeCapabilities
  initialize(): Promise<OperationResult<InitializeResponse>>
  authenticate(methodId: string): Promise<OperationResult<void>>
  logout(): Promise<OperationResult<void>>
  create(configuration: NewSessionRequest, options?: AcpSessionCallOptions): Promise<OperationResult<AcpThreadHandle>>
  open(
    thread: Thread,
    configuration?: NewSessionRequest,
    options?: AcpSessionCallOptions
  ): Promise<OperationResult<AcpThreadHandle>>
}
