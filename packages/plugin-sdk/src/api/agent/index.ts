import type {
  AgentPageContext,
  AgentSessionSummary,
  AgentSummary,
  CreateAgentSessionInput
} from '@cherrystudio/protocol/domain/agent-session'

import type { AbortSignalLike } from '../../shared'
import type { Activation } from '../activation'
import type { HostApiTransport, HostOperation } from '../contract'
import type { WorkspaceEnvironmentProgress, WorkspaceOperationOptions } from '../workspace'

export type { AgentPageContext, AgentSessionSummary, AgentSummary, CreateAgentSessionInput }

export type AgentHostContract = {
  readonly list: HostOperation<void, readonly AgentSummary[]>
  readonly sessions: {
    readonly get: HostOperation<{ readonly sessionId: string }, AgentSessionSummary | null>
    readonly create: HostOperation<CreateAgentSessionInput, AgentSessionSummary, WorkspaceEnvironmentProgress>
  }
  readonly turns: {
    readonly submit: HostOperation<
      { readonly sessionId: string; readonly text: string; readonly context?: readonly AgentPageContext[] },
      boolean
    >
    readonly cancel: HostOperation<{ readonly sessionId: string }, void>
  }
}

export interface AgentApi {
  list(): Promise<readonly AgentSummary[]>
  readonly sessions: {
    get(sessionId: string): Promise<AgentSessionSummary | null>
    create(input: CreateAgentSessionInput, options?: WorkspaceOperationOptions): Promise<AgentSessionSummary>
  }
  readonly turns: {
    /** Submit one context snapshot. The result reports acceptance, not completion. */
    submit(sessionId: string, text: string, context?: readonly AgentPageContext[]): Promise<boolean>
    cancel(sessionId: string): Promise<void>
  }
}

export interface AgentSessionInteractions {
  open(sessionId: string): void
  /** The host confirms and performs permanent deletion. Returns false on dismissal. */
  requestDeletion(sessionId: string): Promise<boolean>
}

export interface AgentWindowCommands {
  readonly sessions: AgentSessionInteractions
  readonly turns?: {
    submit?(input: {
      readonly sessionId: string
      readonly text: string
      readonly context?: readonly AgentPageContext[]
      readonly signal?: AbortSignalLike
      readonly dispatch: () => Promise<boolean>
    }): Promise<boolean>
  }
}

export interface RendererAgentApi extends AgentApi {
  readonly sessions: AgentApi['sessions'] & AgentSessionInteractions
}

export function createAgentApi(
  host: HostApiTransport<{ readonly agent: AgentHostContract }>,
  activation: Activation
): AgentApi
export function createAgentApi(
  host: HostApiTransport<{ readonly agent: AgentHostContract }>,
  activation: Activation,
  window: AgentWindowCommands
): RendererAgentApi
export function createAgentApi(
  host: HostApiTransport<{ readonly agent: AgentHostContract }>,
  { assertActive, invoke, bind }: Activation,
  window?: AgentWindowCommands
): AgentApi | RendererAgentApi {
  const sessions: AgentApi['sessions'] = {
    get: bind((signal, sessionId) => host.call(['agent', 'sessions', 'get'], { sessionId }, { signal })),
    create(input, options) {
      return invoke(
        (signal, onProgress) => host.call(['agent', 'sessions', 'create'], input, { signal, onProgress }),
        options
      )
    }
  }
  const agent: AgentApi = {
    list: bind((signal) => host.call(['agent', 'list'], undefined, { signal })),
    sessions,
    turns: {
      submit: bind((signal, sessionId, text, context) => {
        const snapshot = context?.map(({ id, content }) => ({ id, content }))
        const dispatch = () =>
          host.call(
            ['agent', 'turns', 'submit'],
            snapshot !== undefined ? { sessionId, text, context: snapshot } : { sessionId, text },
            { signal }
          )
        if (window?.turns?.submit) {
          return window.turns.submit({ sessionId, text, context: snapshot, signal, dispatch })
        }
        return dispatch()
      }),
      cancel: bind((signal, sessionId) => host.call(['agent', 'turns', 'cancel'], { sessionId }, { signal }))
    }
  }
  if (!window) return agent
  return {
    ...agent,
    sessions: {
      ...sessions,
      open(sessionId) {
        assertActive()
        window.sessions.open(sessionId)
      },
      requestDeletion: bind((_signal, sessionId) => window.sessions.requestDeletion(sessionId))
    }
  }
}
