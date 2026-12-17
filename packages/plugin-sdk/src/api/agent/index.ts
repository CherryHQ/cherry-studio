import type {
  AgentPageContext,
  AgentSessionSummary,
  AgentSummary,
  CreateAgentSessionInput
} from '@cherrystudio/protocol/domain/agent-session'

import type { Activation } from '../activation'
import type { WorkspaceOperationOptions, WorkspaceEnvironmentProgress } from '../workspace'

export type { AgentPageContext, AgentSessionSummary, AgentSummary, CreateAgentSessionInput }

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

export interface RendererAgentApi extends AgentApi {
  readonly sessions: AgentApi['sessions'] & AgentSessionInteractions
}

type ProvisionInput = Extract<CreateAgentSessionInput, { workspaceId: string }>
type ProvisionRequest = Omit<ProvisionInput, 'provisioner'> & NonNullable<ProvisionInput['provisioner']>

export interface AgentHost {
  listAgents: AgentApi['list']
  getSession: AgentApi['sessions']['get']
  createSession(input: Omit<CreateAgentSessionInput, 'provisioner'>): Promise<AgentSessionSummary>
  provision(
    input: ProvisionRequest,
    progress: (value: WorkspaceEnvironmentProgress) => void
  ): {
    result: Promise<AgentSessionSummary>
    cancel(): void
  }
  submit(
    id: string,
    text: string,
    context?: readonly AgentPageContext[]
  ): Promise<{ mode: 'started' | 'injected' | 'blocked' }>
  cancel: AgentApi['turns']['cancel']
}

export function createAgentApi(host: AgentHost, activation: Activation): AgentApi
export function createAgentApi(
  host: AgentHost,
  activation: Activation,
  actions: AgentSessionInteractions
): RendererAgentApi
export function createAgentApi(
  host: AgentHost,
  { lifetime, assertActive, bind }: Activation,
  actions?: AgentSessionInteractions
): AgentApi | RendererAgentApi {
  const sessions: AgentApi['sessions'] = {
    get: bind((id) => host.getSession(id)),
    async create(input, options) {
      assertActive()
      const signal = options?.signal
      signal?.throwIfAborted()
      const { agentId, name, workspaceId, provisioner } = input
      if (!provisioner) return host.createSession({ agentId, name, workspaceId })
      const { pluginId, provisionerId, options: config } = provisioner
      let finished = false
      const operation = host.provision(
        { agentId, name, workspaceId, pluginId, provisionerId, options: config },
        (progress) => {
          if (!finished && !lifetime.aborted && !signal?.aborted) options?.onProgress?.(progress)
        }
      )
      const cleanup = () => {
        finished = true
        lifetime.removeEventListener('abort', cancel)
        signal?.removeEventListener('abort', cancel)
      }
      const cancel = () => {
        cleanup()
        operation.cancel()
      }
      lifetime.addEventListener('abort', cancel, { once: true })
      signal?.addEventListener('abort', cancel, { once: true })
      if (lifetime.aborted || signal?.aborted) cancel()
      try {
        return await operation.result
      } finally {
        cleanup()
      }
    }
  }
  const agent: AgentApi = {
    list: bind(() => host.listAgents()),
    sessions,
    turns: {
      submit: bind(async (id, text, context) => {
        const snapshot = context?.map(({ id, content }) => ({ id, content }))
        const result = await host.submit(id, text, snapshot)
        return result.mode !== 'blocked'
      }),
      cancel: bind((id) => host.cancel(id))
    }
  }
  if (!actions) return agent
  return {
    ...agent,
    sessions: {
      ...sessions,
      open(id) {
        assertActive()
        actions.open(id)
      },
      requestDeletion: bind((id) => actions.requestDeletion(id))
    }
  }
}
