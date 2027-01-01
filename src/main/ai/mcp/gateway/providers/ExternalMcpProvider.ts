import { pathToFileURL } from 'node:url'

import {
  type CallToolResult,
  type InputRequiredResult,
  isInputRequiredResult,
  type Tool
} from '@modelcontextprotocol/server'

import { application } from '@application'
import type { McpTool } from '@cherrystudio/protocol/domain/mcp'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { mcpServerService } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import { stripCatalogFields } from '@main/ai/mcp/createMcpBridgeServer'
import { bindHostedMount, type HostedMount } from '@main/ai/mcp/hostedMount'
import { resolveMcpRequestOptions } from '@main/ai/mcp/mcpRequestOptions'
import { mcpLegacyResult } from '@main/ai/mcp/toolResult'
import { isLocalExternalMcpToolVisible } from '@main/ai/toolApproval/mcpApproval'
import { stripIncompatibleSchemaPatterns } from '@main/ai/utils/toolSchema'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import type { McpServer as McpServerEntity } from '@shared/data/types/mcpServer'
import { isBrowserMcpServer, isHostedMcpServer } from '@shared/utils/mcp'

import { prefixInputRequiredResult } from '../metaTools'
import { buildExternalGatewayWirePrefix } from '../toolNameMapper'
import type {
  GatewayCallContext,
  GatewayEvalContext,
  GatewayInstructionSection,
  GatewayPreparedCall,
  GatewayToolDescriptor,
  SessionMcpCapabilityProvider
} from '../types'
import {
  DEFAULT_GATEWAY_IDLE_TIMEOUT_MS,
  DEFAULT_GATEWAY_MAX_TOTAL_TIMEOUT_MS,
  GatewayCallWaitTimer
} from '../waitTimer'

const logger = loggerService.withContext('ExternalMcpProvider')

interface BoundExternalServer {
  readonly server: McpServerEntity
  readonly wirePrefix: string
  readonly mount?: HostedMount
}

interface PreparedExternalBinding {
  readonly serverId: string
  readonly mount?: HostedMount
  readonly verifyBinding: () => { readonly valid: boolean; readonly reason?: string }
}

function isServerAttachedToAgent(agentId: string, serverId: string): boolean {
  const agent = agentService.getAgent(agentId)
  if (!agent?.mcps?.length) return false
  return agent.mcps.some((entry) => mcpServerService.findByIdOrName(entry)?.id === serverId)
}

export interface ExternalMcpProviderInput {
  readonly sessionId: string
  readonly agentId: string
}

function toSdkTool(tool: McpTool): Tool {
  const sdkTool = stripCatalogFields(tool) as Tool
  delete sdkTool.outputSchema
  if (sdkTool.inputSchema && typeof sdkTool.inputSchema === 'object') {
    sdkTool.inputSchema = stripIncompatibleSchemaPatterns(sdkTool.inputSchema)
  }
  return sdkTool
}

/**
 * Dynamically aggregates user-attached external `agent.mcps` inside the single `cherry_studio`
 * gateway, respecting live `disabledTools`, headless read-only filtering, and hosted mounts.
 */
export class ExternalMcpProvider implements SessionMcpCapabilityProvider {
  readonly id = 'external-mcps'
  private readonly membershipControllers = new Map<string, AbortController>()
  private agentUpdateSub?: { dispose(): void }
  private disposed = false

  constructor(private readonly input: ExternalMcpProviderInput) {
    this.agentUpdateSub = agentService.onAgentUpdated?.((event) => {
      if (event.agentId === this.input.agentId) {
        this.reconcileMemberships()
      }
    })
  }

  private resolveAttachedServerIds(): Set<string> {
    const agent = agentService.getAgent(this.input.agentId)
    const ids = new Set<string>()
    if (!agent?.mcps?.length) return ids
    for (const entry of agent.mcps) {
      const server = mcpServerService.findByIdOrName(entry)
      if (server) ids.add(server.id)
    }
    return ids
  }

  private reconcileMemberships(): void {
    if (this.membershipControllers.size === 0) return
    const attached = this.resolveAttachedServerIds()
    for (const [serverId, controller] of this.membershipControllers) {
      if (!attached.has(serverId)) {
        this.membershipControllers.delete(serverId)
        controller.abort(new Error(`MCP server was detached from this agent: ${serverId}`))
      }
    }
  }

  private resolveBoundServers(options?: { readonly bindHosted?: boolean }): BoundExternalServer[] {
    const agent = agentService.getAgent(this.input.agentId)
    if (!agent?.mcps?.length) return []

    const bindHosted = options?.bindHosted !== false
    const result: BoundExternalServer[] = []
    const seenIds = new Set<string>()
    for (const mcpId of agent.mcps) {
      const server = mcpServerService.findByIdOrName(mcpId)
      if (!server || !server.isActive || isBrowserMcpServer(server)) continue
      if (seenIds.has(server.id)) continue
      seenIds.add(server.id)

      let mount: HostedMount | undefined
      if (isHostedMcpServer(server) && bindHosted) {
        mount = bindHostedMount(server, this.input.sessionId, this.input.agentId)
        if (!mount) {
          logger.debug('Skipping hosted MCP server without active mount', {
            agentId: this.input.agentId,
            serverId: server.id
          })
          continue
        }
      }
      result.push({ server, wirePrefix: buildExternalGatewayWirePrefix(server.name), mount })
    }
    return result
  }

  hasPotentialTools(): boolean {
    return this.resolveBoundServers().length > 0
  }

  async listTools(ctx: GatewayEvalContext): Promise<readonly GatewayToolDescriptor[]> {
    this.reconcileMemberships()
    const catalog = application.getExisting('McpCatalogService')
    if (!catalog) return []

    const bound = this.resolveBoundServers()
    const descriptors: GatewayToolDescriptor[] = []
    for (const entry of bound) {
      const allowed = entry.mount?.live()
      if (entry.mount && !allowed) continue
      const tools = catalog.listTools(entry.server.id, { includeDisabled: false, audience: 'model' })
      for (const tool of tools) {
        if (allowed && !allowed(tool.name)) continue
        const visible = isLocalExternalMcpToolVisible(
          entry.wirePrefix,
          entry.server.id,
          { id: tool.id, name: tool.name, readOnlyHint: tool.annotations?.readOnlyHint },
          {
            headless: ctx.headless,
            disabled: ctx.disabledTools,
            serverName: entry.server.name
          }
        )
        if (!visible) continue
        descriptors.push({
          canonicalKey: `ext:${entry.server.id}/${tool.name}`,
          wirePrefix: entry.wirePrefix,
          rawToolName: tool.name,
          serverDisplayName: entry.server.name,
          displayName: `${entry.server.name}: ${tool.title ?? tool.name}`,
          target: {
            kind: 'external',
            serverId: entry.server.id,
            serverName: entry.server.name,
            wireServerName: entry.wirePrefix,
            resolvePolicyTool: (toolName) => {
              const latest = catalog
                .listTools(entry.server.id, { includeDisabled: true, audience: 'model' })
                .find((item) => item.name === toolName)
              return latest
                ? { id: latest.id, name: latest.name, readOnlyHint: latest.annotations?.readOnlyHint }
                : { name: toolName }
            }
          },
          tool: toSdkTool(tool),
          providerId: this.id
        })
      }
    }
    return descriptors
  }

  prepareCall(descriptor: GatewayToolDescriptor): GatewayPreparedCall {
    if (descriptor.target.kind !== 'external') {
      return { error: 'Invalid external MCP descriptor' }
    }
    const serverId = descriptor.target.serverId
    if (!isServerAttachedToAgent(this.input.agentId, serverId)) {
      return { error: `MCP server is no longer attached to this agent: ${serverId}` }
    }
    const server = mcpServerService.findByIdOrName(serverId)
    if (!server || !server.isActive) {
      return { error: `MCP server is no longer active: ${serverId}` }
    }
    const mount = isHostedMcpServer(server)
      ? bindHostedMount(server, this.input.sessionId, this.input.agentId)
      : undefined
    if (isHostedMcpServer(server) && (!mount || !mount.current(descriptor.rawToolName))) {
      return { error: 'Hosted MCP mount expired' }
    }
    let membershipController = this.membershipControllers.get(serverId)
    if (!membershipController || membershipController.signal.aborted) {
      membershipController = new AbortController()
      this.membershipControllers.set(serverId, membershipController)
    }
    const capturedController = membershipController
    const verifyBinding = (): { readonly valid: boolean; readonly reason?: string } => {
      if (capturedController.signal.aborted || this.membershipControllers.get(serverId) !== capturedController) {
        return { valid: false, reason: `MCP server membership was revoked for this agent: ${serverId}` }
      }
      if (!isServerAttachedToAgent(this.input.agentId, serverId)) {
        this.reconcileMemberships()
        return { valid: false, reason: `MCP server is no longer attached to this agent: ${serverId}` }
      }
      const latest = mcpServerService.findByIdOrName(serverId)
      if (!latest || !latest.isActive) {
        return { valid: false, reason: `MCP server is no longer active: ${serverId}` }
      }
      if (mount && !mount.current(descriptor.rawToolName)) {
        return { valid: false, reason: 'Hosted MCP mount expired' }
      }
      return { valid: true }
    }
    const binding: PreparedExternalBinding = { serverId, mount, verifyBinding }
    const bindingSignal = mount
      ? AbortSignal.any([capturedController.signal, mount.scope.signal])
      : capturedController.signal
    return {
      binding,
      bindingSignal,
      verifyBinding
    }
  }

  getInstructions(): readonly GatewayInstructionSection[] | undefined {
    const runtime = application.getExisting('McpRuntimeService')
    if (!runtime || typeof runtime.getConnectedServerInstructions !== 'function') return undefined
    const bound = this.resolveBoundServers({ bindHosted: false }).sort((a, b) =>
      a.server.name < b.server.name ? -1 : a.server.name > b.server.name ? 1 : 0
    )
    const sections: GatewayInstructionSection[] = []
    for (const entry of bound) {
      const text = runtime.getConnectedServerInstructions(entry.server.id)?.text?.trim()
      if (text) sections.push({ label: entry.server.name, text })
    }
    return sections.length > 0 ? sections : undefined
  }

  async callTool(
    descriptor: GatewayToolDescriptor,
    args: Record<string, unknown>,
    ctx: GatewayCallContext
  ): Promise<CallToolResult | InputRequiredResult> {
    if (descriptor.target.kind !== 'external') {
      return { isError: true, content: [{ type: 'text', text: 'Invalid external MCP descriptor' }] }
    }
    const prepared = ctx.binding as PreparedExternalBinding | undefined
    const bindingResult = prepared?.verifyBinding()
    if (bindingResult && !bindingResult.valid) {
      return { isError: true, content: [{ type: 'text', text: bindingResult.reason ?? 'MCP binding expired' }] }
    }
    const serverId = descriptor.target.serverId
    if (!prepared && !isServerAttachedToAgent(this.input.agentId, serverId)) {
      return { isError: true, content: [{ type: 'text', text: `MCP server is no longer attached: ${serverId}` }] }
    }
    const server = mcpServerService.findByIdOrName(serverId)
    if (!server || !server.isActive) {
      return { isError: true, content: [{ type: 'text', text: `MCP server is no longer active: ${serverId}` }] }
    }
    const mount = prepared
      ? prepared.mount
      : isHostedMcpServer(server)
        ? bindHostedMount(server, this.input.sessionId, this.input.agentId)
        : undefined
    if (isHostedMcpServer(server) && (!mount || !mount.current(descriptor.rawToolName))) {
      return { isError: true, content: [{ type: 'text', text: 'Hosted MCP mount expired' }] }
    }

    let workingDirectory: string | undefined
    try {
      const session = agentSessionService.getById(this.input.sessionId)
      workingDirectory = getSessionWorkingDirectory(session)
    } catch {
      workingDirectory = undefined
    }
    const interactionContext = {
      agentId: this.input.agentId,
      sessionId: this.input.sessionId,
      topicId: buildAgentSessionTopicId(this.input.sessionId),
      ...(workingDirectory ? { roots: [{ uri: pathToFileURL(workingDirectory).href, name: 'workspace' }] } : {})
    }

    const mcpRuntime = application.get('McpRuntimeService')
    const taskService = application.getExisting('McpTaskService')
    const policy = resolveMcpRequestOptions(server)
    const idleTimeoutMs = server.timeout ? Math.max(1000, policy.timeout) : DEFAULT_GATEWAY_IDLE_TIMEOUT_MS
    const maxTotalTimeoutMs = Math.max(policy.maxTotalTimeout ?? DEFAULT_GATEWAY_MAX_TOTAL_TIMEOUT_MS, idleTimeoutMs)
    const resetTimeoutOnProgress = policy.resetTimeoutOnProgress === true
    const waitTimer = new GatewayCallWaitTimer({
      signal: ctx.signal,
      idleTimeoutMs,
      maxTotalTimeoutMs,
      label: `${server.name}:${descriptor.rawToolName}`
    })
    const onProgress = (progress: { progress: number; total?: number; message?: string }) => {
      if (resetTimeoutOnProgress) waitTimer.touch()
      return ctx.onProgress?.(progress)
    }
    const useForwardInputRequired =
      !ctx.elicitInput &&
      !isHostedMcpServer(server) &&
      (ctx.inputResponses !== undefined ||
        ctx.requestState !== undefined ||
        Boolean(ctx.clientCapabilities && typeof ctx.clientCapabilities.elicitation === 'object')) &&
      typeof mcpRuntime.forwardRequest === 'function'
    if (useForwardInputRequired) {
      try {
        const result = await mcpRuntime.forwardRequest(
          serverId,
          'tools/call',
          {
            name: descriptor.rawToolName,
            arguments: args,
            ...(ctx.inputResponses !== undefined ? { inputResponses: ctx.inputResponses } : {}),
            ...(ctx.requestState !== undefined ? { requestState: ctx.requestState } : {})
          },
          {
            signal: waitTimer.signal,
            capabilities: ctx.clientCapabilities ?? {},
            callerKey: ctx.callerKey,
            timeoutOverride: {
              timeoutMs: maxTotalTimeoutMs,
              resetTimeoutOnProgress: true,
              maxTotalTimeoutMs
            },
            onProgress: (progress, total) => {
              if (resetTimeoutOnProgress) waitTimer.touch()
              void ctx.onProgress?.({ progress, ...(total === undefined ? {} : { total }) })
            }
          }
        )
        if (isInputRequiredResult(result)) return prefixInputRequiredResult(server.name, result)
        return mcpLegacyResult(result as CallToolResult)
      } finally {
        waitTimer.dispose()
      }
    }
    const enrichedInteractionContext = ctx.elicitInput
      ? {
          ...interactionContext,
          ...(ctx.elicitCapabilities ? { elicitationCapabilities: ctx.elicitCapabilities } : {}),
          requestElicitation: async (
            request: Parameters<NonNullable<GatewayCallContext['elicitInput']>>[1],
            elicitSignal: AbortSignal
          ) => {
            waitTimer.pause()
            try {
              return await ctx.elicitInput!(server.name, request, elicitSignal)
            } finally {
              waitTimer.resume()
            }
          }
        }
      : interactionContext
    const call = {
      ...(mount && { mount }),
      name: descriptor.rawToolName,
      args,
      audience: 'model' as const,
      signal: waitTimer.signal,
      interactionContext: enrichedInteractionContext,
      ...(!ctx.elicitInput
        ? {
            onDesktopElicitation: () => {
              waitTimer.pause()
              const resumeOuter = ctx.onExternalWait?.()
              return () => {
                resumeOuter?.()
                waitTimer.resume()
              }
            }
          }
        : {}),
      onProgress,
      timeoutOverride: {
        timeoutMs: maxTotalTimeoutMs,
        resetTimeoutOnProgress: true,
        maxTotalTimeoutMs
      }
    }
    try {
      const result = taskService
        ? await taskService.callToolWithTaskSupport({ serverId, ...call })
        : await mcpRuntime.callTool({ serverId, ...call })
      if (mount && !mount.current(descriptor.rawToolName)) {
        return { isError: true, content: [{ type: 'text', text: 'Hosted MCP mount expired' }] }
      }
      return mcpLegacyResult(result)
    } finally {
      waitTimer.dispose()
    }
  }

  subscribeChanges(onChanged: () => void): () => void {
    const catalog = application.getExisting('McpCatalogService')
    if (!catalog) return () => {}
    const disposable = catalog.onToolsCacheUpdated(({ serverId }) => {
      const bound = this.resolveBoundServers({ bindHosted: false })
      if (bound.some((entry) => entry.server.id === serverId)) onChanged()
    })
    return () => disposable.dispose()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.agentUpdateSub?.dispose()
    this.agentUpdateSub = undefined
    for (const controller of this.membershipControllers.values()) {
      controller.abort(new Error('External MCP provider disposed'))
    }
    this.membershipControllers.clear()
  }
}
