import { type CallToolResult, McpServer } from '@modelcontextprotocol/server'

import { application } from '@application'
import { agentChannelService } from '@data/services/AgentChannelService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { loggerService } from '@logger'
import { resolveAgentCapabilities, resolveAutomationAccess } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { approveLocalAutomation } from '@main/ai/toolApproval/mcpApproval'
import {
  AUTOMATION_REPL_TITLE,
  AUTOMATION_RESET_TITLE,
  automationReplInput,
  automationReplResetInput,
  buildAutomationReplDescription
} from '@main/ai/tools/automationRepl'
import type { AutomationAccess, AutomationRun } from '@main/services/automation'
import { withComponentPreferences } from '@main/services/plugins/builtin/mcpPreferences'
import { browserPlugin, computerUsePlugin, isPluginToolEnabled } from '@main/services/plugins/builtinAgentPlugins'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'

const logger = loggerService.withContext('AutomationReplAdapter')

export interface AutomationReplServerOptions {
  browserOnly?: boolean
  skipApproval?: boolean
  permissionMode?: () => AgentPermissionMode | undefined
  isBrowserAllowed?: () => boolean
  isComputerAllowed?: () => boolean
  isReadOnly?: () => boolean
}

export interface AutomationReplController {
  createServer(): McpServer
  dispose(): Promise<void>
}

function toMcpResult({ content, isError }: CallToolResult): CallToolResult {
  // Claude replaces text content with structuredContent; REPL metadata must not hide observations.
  return { content, isError }
}

/** Own one turn-gated Automation REPL session controller that can serve long-lived or per-request MCP servers. */
export function createAutomationReplController(
  sessionId: string,
  agentId: string,
  options?: AutomationReplServerOptions
): AutomationReplController {
  const service = application.get('AutomationReplService')
  const runtime = application.get('AgentSessionRuntimeService')
  const owner = {
    kind: 'agent' as const,
    sessionId,
    ownerId: agentId,
    label: `${agentService.getAgent(agentId)?.name ?? agentId} · ${sessionId.slice(0, 8)}`
  }
  let active: { id: string; run: AutomationRun } | undefined
  let finishing = Promise.resolve()
  let closed = false
  const capabilities = (
    tool = 'js',
    agent = agentService.getAgent(agentId),
    channelLinked = Boolean(agentChannelService.findBySessionId(sessionId))
  ) => {
    const browserEnabled = isPluginToolEnabled(browserPlugin, tool) && (options?.isBrowserAllowed?.() ?? true)
    if (options?.browserOnly) return { browser: browserEnabled, computer: false }
    if (!agent) return { browser: false, computer: false }
    return resolveAutomationAccess(agent, {
      channelLinked,
      browserEnabled,
      computerUseEnabled: isPluginToolEnabled(computerUsePlugin, tool) && (options?.isComputerAllowed?.() ?? true)
    })
  }
  const access = (): AutomationAccess => {
    const agent = agentService.getAgent(agentId)
    if (
      closed ||
      !agent ||
      agentSessionService.getById(sessionId).agentId !== agentId ||
      !runtime.getLiveAssistantMessageId(sessionId) ||
      resolveAgentCapabilities(agent).environment !== 'open' ||
      agentChannelService.findBySessionId(sessionId)
    ) {
      throw new Error('Automation requires an active local Agent task')
    }
    const livePermissionMode = options?.permissionMode ? options.permissionMode() : agent.configuration?.permission_mode
    const browserReadOnly = options?.isReadOnly ? Boolean(options.isReadOnly()) : livePermissionMode === 'plan'
    const allowed = capabilities('js', agent, false)
    // Plan mode is strictly read-only, so mutating desktop control stays disabled even if browser inspection is allowed.
    const effectiveComputer = allowed.computer && livePermissionMode !== 'plan'
    const base: AutomationAccess = {
      browser: allowed.browser,
      computer: effectiveComputer,
      ...(browserReadOnly ? { browserReadOnly: true } : {})
    }
    if (!effectiveComputer) return base
    return {
      ...base,
      traceOperation: (runId, attributes) => {
        // A row roll keeps the run but moves its stream to the successor reply.
        if (active?.id !== runId) return
        const replyId = runtime.getLiveAssistantMessageId(sessionId)
        if (replyId)
          application
            .get('AiStreamManager')
            .recordComputerOperation(buildAgentSessionTopicId(sessionId), replyId, attributes)
      },
      computerApproval: {
        bypass: livePermissionMode === 'bypassPermissions',
        windowId: runtime.getMcpInteractionHost(sessionId)?.windowId
      }
    }
  }
  let turn = new AbortController()
  const finish = () => {
    turn.abort()
    turn = new AbortController()
    const previous = active?.run
    active = undefined
    const cleanup = previous?.finish()
    finishing = Promise.all([finishing, cleanup])
      .then(() => {})
      .catch((error) => logger.warn('Automation turn cleanup failed', { error }))
  }
  const terminal = runtime.onTurnTerminal((event) => {
    if (event.sessionId === sessionId && event.boundary !== 'row-roll') finish()
  })
  const idle = runtime.onRuntimeIdle((event) => {
    if (event.sessionId === sessionId && !runtime.getLiveAssistantMessageId(sessionId)) finish()
  })
  const currentRun = async (tool: 'js' | 'reset', input: Record<string, unknown>, signal: AbortSignal) => {
    const requestSignal = AbortSignal.any([signal, turn.signal])
    await finishing
    requestSignal.throwIfAborted()
    access()
    if (options?.browserOnly && !options.skipApproval) {
      await approveLocalAutomation(
        sessionId,
        tool,
        input,
        requestSignal,
        options.permissionMode ?? (() => undefined),
        () => runtime.getInteractionState(sessionId),
        () => agentService.getAgent(agentId)?.disabledTools,
        (request) => runtime.presentLocalToolApproval(sessionId, request)
      )
      requestSignal.throwIfAborted()
      if (!access().browser || !capabilities(tool).browser) throw new Error('Browser control is disabled')
    } else if (options?.skipApproval || options?.browserOnly) {
      const live = access()
      const caps = capabilities(tool)
      const hasSurface = (live.browser && caps.browser) || (live.computer && caps.computer)
      if (!hasSurface) throw new Error('Automation control is disabled')
    }
    if (!active) {
      const id = runtime.getLiveAssistantMessageId(sessionId)!
      active = { id, run: service.beginRun(owner, id, access) }
    }
    return active.run
  }
  let cleanup: Promise<void> | undefined
  const dispose = () => {
    if (cleanup) return cleanup
    closed = true
    terminal.dispose()
    idle.dispose()
    finish()
    cleanup = finishing.then(() => service.close(owner))
    return cleanup
  }
  const createServer = (): McpServer => {
    const server = new McpServer({ name: 'automation', version: '1.0.0' })
    const description = buildAutomationReplDescription(capabilities())
    server.registerTool(
      'js',
      { title: AUTOMATION_REPL_TITLE, description, inputSchema: automationReplInput },
      async ({ code }, context) =>
        toMcpResult(
          await (await currentRun('js', { code }, context.mcpReq.signal)).execute(code, context.mcpReq.signal)
        )
    )
    server.registerTool(
      'reset',
      {
        title: AUTOMATION_RESET_TITLE,
        description:
          'Clear automation JS state and release control leases. Does not close pages or resume user-stopped control.',
        inputSchema: automationReplResetInput
      },
      async (_, context) => toMcpResult(await (await currentRun('reset', {}, context.mcpReq.signal)).reset())
    )
    return withComponentPreferences(server, 'automation', {
      allowed: (tool) => {
        const allowed = capabilities(tool)
        return allowed.browser || allowed.computer
      }
    })
  }
  return { createServer, dispose }
}

export function createAutomationReplServer(
  sessionId: string,
  agentId: string,
  options?: AutomationReplServerOptions
): McpServer {
  const controller = createAutomationReplController(sessionId, agentId, options)
  const server = controller.createServer()
  const close = server.close.bind(server)
  server.server.onclose = () => {
    void controller.dispose().catch((error) => logger.warn('Automation disconnect cleanup failed', { error }))
  }
  server.close = async () => {
    try {
      await controller.dispose()
    } finally {
      await close()
    }
  }
  return server
}
