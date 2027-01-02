import type { CallToolResult } from '@modelcontextprotocol/server'

import { createAutomationReplController, type AutomationReplController } from '@main/ai/mcp/servers/automationRepl'
import { BROWSER_TOOL_GROUP } from '@shared/ai/browserTools'
import { COMPUTER_USE_TOOL_GROUP } from '@shared/ai/computerUseTools'
import { CHERRY_MCP_SERVER, buildRawMcpToolName, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'

import type {
  GatewayCallContext,
  GatewayEvalContext,
  GatewayPreparedCall,
  GatewayToolDescriptor,
  SessionMcpCapabilityProvider
} from '../types'
import { callInProcessTool, connectInProcessMcpServer, listInProcessTools } from './inProcessMcpProvider'

export interface AutomationProviderInput {
  readonly sessionId: string
  readonly agentId: string
  readonly permissionMode?: () => AgentPermissionMode | undefined
  readonly isBrowserAllowed?: () => boolean
  readonly isBrowserReadOnly?: () => boolean
  readonly isComputerAllowed?: () => boolean
}

/** Exposes Cherry browser and desktop automation (`automation__js` / `automation__reset`) through the unified gateway. */
export class AutomationProvider implements SessionMcpCapabilityProvider {
  readonly id = 'automation'
  private controller?: AutomationReplController
  private connection?: Awaited<ReturnType<typeof connectInProcessMcpServer>>
  private connectInFlight?: Promise<void>
  private disposed = false

  constructor(private readonly input: AutomationProviderInput) {}

  private hasActiveSurface(disabledTools?: readonly string[]): boolean {
    const browserAllowed =
      (this.input.isBrowserAllowed ? this.input.isBrowserAllowed() : false) &&
      !disabledTools?.includes(BROWSER_TOOL_GROUP)
    const computerAllowed =
      (this.input.isComputerAllowed ? this.input.isComputerAllowed() : false) &&
      !disabledTools?.includes(COMPUTER_USE_TOOL_GROUP)
    return browserAllowed || computerAllowed
  }

  hasPotentialTools(): boolean {
    return this.hasActiveSurface()
  }

  private ensureConnected(): Promise<void> {
    if (this.connection || this.disposed || !this.hasPotentialTools()) return Promise.resolve()
    if (this.connectInFlight) return this.connectInFlight

    const task = (async () => {
      // Skip inner approval because SessionMcpGateway runs the unified single approval gate for all providers.
      const controller = createAutomationReplController(this.input.sessionId, this.input.agentId, {
        skipApproval: true,
        isBrowserAllowed: this.input.isBrowserAllowed ?? (() => false),
        isComputerAllowed: this.input.isComputerAllowed ?? (() => false),
        isReadOnly: this.input.isBrowserReadOnly,
        permissionMode: this.input.permissionMode
      })
      try {
        const connection = await connectInProcessMcpServer('automation', () => controller.createServer())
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
    if (ctx.headless || !this.hasActiveSurface(ctx.disabledTools)) return []
    await this.ensureConnected()
    if (!this.connection || this.disposed) return []
    const tools = await listInProcessTools(this.connection.client)
    return tools
      .filter(
        (tool) =>
          !isAgentMcpToolDisabled(buildRawMcpToolName(CHERRY_MCP_SERVER.AUTOMATION, tool.name), ctx.disabledTools)
      )
      .map((tool) => ({
        canonicalKey: `${CHERRY_MCP_SERVER.AUTOMATION}/${tool.name}`,
        wirePrefix: 'automation',
        rawToolName: tool.name,
        serverDisplayName: CHERRY_MCP_SERVER.AUTOMATION,
        displayName: tool.title ?? tool.name,
        target: { kind: 'builtin', serverId: CHERRY_MCP_SERVER.AUTOMATION },
        tool,
        providerId: this.id
      }))
  }

  prepareCall(
    _descriptor: GatewayToolDescriptor,
    _args: Record<string, unknown>,
    ctx: GatewayEvalContext
  ): GatewayPreparedCall {
    if (!this.hasActiveSurface(ctx.disabledTools)) {
      return { error: 'Automation control is disabled for this agent.' }
    }
    return {}
  }

  async callTool(
    descriptor: GatewayToolDescriptor,
    args: Record<string, unknown>,
    ctx: GatewayCallContext
  ): Promise<CallToolResult> {
    if (!this.connection) {
      return { isError: true, content: [{ type: 'text', text: 'Automation is unavailable' }] }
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
