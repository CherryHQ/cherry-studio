import type { CallToolResult } from '@modelcontextprotocol/server'

import { createRedactionController, redactionLeaseTools } from '@main/ai/mcp/servers/redactionServer'
import { CHERRY_MCP_SERVER, buildRawMcpToolName, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'

import type {
  GatewayCallContext,
  GatewayEvalContext,
  GatewayToolDescriptor,
  SessionMcpCapabilityProvider
} from '../types'
import { callInProcessTool, connectInProcessMcpServer, listInProcessTools } from './inProcessMcpProvider'

export interface RedactionProviderInput {
  readonly sessionId: string
  readonly agentId: string
  readonly signal: AbortSignal
  readonly permissionMode: () => AgentPermissionMode | undefined
  readonly turnSignal?: () => AbortSignal
}

/** Exposes Cherry redaction tools (`redaction__<tool>`) inside the unified `cherry_studio` gateway. */
export class RedactionProvider implements SessionMcpCapabilityProvider {
  readonly id = 'redaction'
  private controller?: ReturnType<typeof createRedactionController>
  private connection?: Awaited<ReturnType<typeof connectInProcessMcpServer>>
  private connectInFlight?: Promise<void>
  private disposed = false

  constructor(private readonly input: RedactionProviderInput) {}

  hasPotentialTools(): boolean {
    try {
      return redactionLeaseTools({ sessionId: this.input.sessionId, agentId: this.input.agentId }).size > 0
    } catch {
      return false
    }
  }

  private ensureConnected(): Promise<void> {
    if (this.connection || this.disposed || !this.hasPotentialTools()) return Promise.resolve()
    if (this.connectInFlight) return this.connectInFlight

    const task = (async () => {
      const controller = createRedactionController({
        sessionId: this.input.sessionId,
        agentId: this.input.agentId,
        permissionMode: this.input.permissionMode,
        signal: this.input.signal,
        turnSignal: this.input.turnSignal,
        skipApproval: true
      })
      try {
        const connection = await connectInProcessMcpServer('redaction', () => controller.createServer())
        if (this.disposed) {
          await connection.dispose()
          await controller.dispose()
          return
        }
        this.controller = controller
        this.connection = connection
      } catch (error) {
        await controller.dispose().catch(() => {})
        throw error
      }
    })()
    this.connectInFlight = task
    void task.finally(() => {
      if (this.connectInFlight === task) this.connectInFlight = undefined
    })
    return task
  }

  async listTools(ctx: GatewayEvalContext): Promise<readonly GatewayToolDescriptor[]> {
    if (ctx.headless || !this.hasPotentialTools()) return []
    await this.ensureConnected()
    if (!this.connection || this.disposed) return []
    const tools = await listInProcessTools(this.connection.client)
    return tools
      .filter(
        (tool) => !isAgentMcpToolDisabled(buildRawMcpToolName(CHERRY_MCP_SERVER.APP, tool.name), ctx.disabledTools)
      )
      .map((tool) => ({
        canonicalKey: `redaction/${tool.name}`,
        wirePrefix: 'redaction',
        rawToolName: tool.name,
        serverDisplayName: CHERRY_MCP_SERVER.APP,
        displayName: tool.title ?? tool.name,
        target: { kind: 'builtin', serverId: CHERRY_MCP_SERVER.APP },
        tool,
        providerId: this.id
      }))
  }

  async callTool(
    descriptor: GatewayToolDescriptor,
    args: Record<string, unknown>,
    ctx: GatewayCallContext
  ): Promise<CallToolResult> {
    if (!this.connection) {
      return { isError: true, content: [{ type: 'text', text: 'Redaction tools are unavailable' }] }
    }
    return callInProcessTool(this.connection.client, descriptor.rawToolName, args, ctx.signal, {
      onProgress: ctx.onProgress
    })
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const connection = this.connection
    const controller = this.controller
    this.connection = undefined
    this.controller = undefined
    await Promise.allSettled([connection?.dispose(), controller?.dispose()])
  }
}
