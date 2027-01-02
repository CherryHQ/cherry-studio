import { randomUUID } from 'node:crypto'

import { application } from '@application'
import type { McpSessionOwner } from '@cherrystudio/protocol/domain/mcp'
import { mcpServerService } from '@data/services/McpServerService'
import { bindHostedMount } from '@main/ai/mcp/hostedMount'
import { discoverLocalMcpServers, importLocalMcpServer } from '@main/ai/mcp/localMcpDiscovery'
import { readMcpResourcePreview } from '@main/ai/mcp/resourcePreview'
import type { mcpRequestSchemas } from '@shared/ipc/schemas/mcp'
import type { IpcHandlersFor } from '@shared/ipc/types'
import { isHostedMcpServer } from '@shared/utils/mcp'

function desktopMount(serverId: string, owner: McpSessionOwner | undefined, senderId: string | null) {
  if (!owner || !senderId) return
  const server = mcpServerService.getById(serverId)
  return isHostedMcpServer(server) ? bindHostedMount(server, owner.sessionId, owner.agentId) : undefined
}

/**
 * MCP request handlers delegating to McpRuntimeService and McpCatalogService.
 */
export const mcpHandlers: IpcHandlersFor<typeof mcpRequestSchemas> = {
  'mcp.app.open': async (input, { senderId }) => {
    if (!senderId) throw new Error('MCP App requires a managed window')
    return application.get('McpAppViewService').open(senderId, input)
  },
  'mcp.app.close': async ({ id }, { senderId }) => {
    if (senderId) await application.get('McpAppViewService').close(senderId, id)
  },
  'mcp.catalog.observe': async ({ serverId, requestId }, { senderId }) => {
    if (!senderId) throw new Error('MCP catalog observation requires a managed window')
    application.get('McpRuntimeService').observeDesktopCatalog(senderId, requestId, serverId)
  },
  'mcp.resource.observe': async ({ serverId, requestId, uri }, { senderId }) => {
    if (!senderId) throw new Error('MCP resource observation requires a managed window')
    return application.get('McpRuntimeService').observeDesktopResource(senderId, requestId, serverId, uri)
  },
  // Server lifecycle + per-server queries.
  'mcp.server.remove': async ({ serverId }) => {
    await application.get('McpRuntimeService').removeServer(serverId)
  },
  'mcp.server.was_removed': ({ serverId }) => application.get('McpRuntimeService').wasRemoved(serverId),
  'mcp.server.restart': async ({ serverId }) => {
    await application.get('McpRuntimeService').restartServer(serverId)
  },
  'mcp.server.stop': async ({ serverId }) => {
    await application.get('McpRuntimeService').stopServer(serverId)
  },
  'mcp.server.authorize': async ({ serverId }, { senderId }) => {
    await application.get('McpRuntimeService').authorizeServer(serverId, senderId ?? undefined)
  },
  'mcp.server.submit_oauth_callback': async ({ serverId, callbackUrl }) => {
    application.get('McpRuntimeService').submitOAuthCallback(serverId, callbackUrl)
  },
  'mcp.server.cancel_authorization': async ({ serverId }) => {
    application.get('McpRuntimeService').cancelAuthorization(serverId)
  },
  'mcp.server.refresh_tools': async ({ serverId }) => {
    await application.get('McpCatalogService').refreshTools(serverId)
  },
  'mcp.server.list_skills': async ({ serverId, requestId, includeDisabled, owner }, { senderId }) => {
    if (!senderId) throw new Error('MCP skill discovery requires a managed window')
    return application
      .get('McpRuntimeService')
      .runDesktopRequest(senderId, requestId, (signal) =>
        application
          .get('McpCatalogService')
          .listSkills(serverId, signal, includeDisabled, desktopMount(serverId, owner, senderId))
      )
  },
  'mcp.server.list_prompts': async ({ serverId, owner }, { senderId }) =>
    application.get('McpCatalogService').listPrompts(serverId, undefined, desktopMount(serverId, owner, senderId)),
  'mcp.server.list_resources': async ({ serverId, owner }, { senderId }) =>
    application.get('McpCatalogService').listResources(serverId, undefined, desktopMount(serverId, owner, senderId)),
  'mcp.server.list_resource_templates': async ({ serverId, owner }, { senderId }) =>
    application
      .get('McpCatalogService')
      .listResourceTemplates(serverId, undefined, desktopMount(serverId, owner, senderId)),
  'mcp.server.get_instructions': async ({ serverId }) =>
    application.get('McpRuntimeService').getConnectedServerInstructions(serverId),
  'mcp.server.get_prompt': async ({ serverId, owner, name, args, requestId = randomUUID(), topicId }, { senderId }) => {
    if (!senderId) throw new Error('MCP prompt request requires a managed window')
    const runtime = application.get('McpRuntimeService')
    return runtime.runDesktopRequest(senderId, requestId, (signal) =>
      runtime.getPrompt({
        serverId,
        mount: desktopMount(serverId, owner, senderId),
        name,
        args,
        signal,
        interactionContext: { windowId: senderId, topicId: topicId ?? requestId, requestId }
      })
    )
  },
  'mcp.server.read_resource_preview': async (
    { serverId, owner, uri, maxChars, refresh, requestId = randomUUID(), topicId },
    { senderId }
  ) => {
    if (!senderId) throw new Error('MCP resource request requires a managed window')
    return application.get('McpRuntimeService').runDesktopRequest(senderId, requestId, (signal) =>
      readMcpResourcePreview({
        serverId,
        mount: desktopMount(serverId, owner, senderId),
        uri,
        maxChars,
        refresh,
        signal,
        interactionContext: { windowId: senderId, topicId: topicId ?? requestId, requestId }
      })
    )
  },
  'mcp.server.get_version': async ({ serverId, connect }) =>
    application
      .get('McpRuntimeService')
      .getServerVersion(serverId, { mode: connect === false ? 'connected-only' : 'connect' }),
  'mcp.server.get_logs': async ({ serverId }) => application.get('McpRuntimeService').getServerLogs(serverId),
  'mcp.server.import_local': ({ id }) => importLocalMcpServer(id),
  'mcp.server.discover_local': async () => discoverLocalMcpServers(),
  'mcp.protocol_install.list_pending': async (_input, { senderId }) =>
    senderId ? application.get('ProtocolService').listPendingMcpInstallRequests(senderId) : [],
  'mcp.protocol_install.install': async ({ requestId }, { senderId }) => {
    if (!senderId) throw new Error('MCP protocol install request not found')
    return application.get('ProtocolService').installPendingMcpInstallRequest(senderId, requestId)
  },
  'mcp.protocol_install.cancel': async ({ requestId }, { senderId }) => {
    if (senderId) application.get('ProtocolService').cancelPendingMcpInstallRequest(senderId, requestId)
  },
  // In-flight tool-call control.
  'mcp.tool.abort_call': async ({ callId, scope }) => application.get('McpRuntimeService').abortTool(callId, scope),
  'mcp.interaction.respond': async (response, { senderId }) =>
    application.get('McpRuntimeService').respondInteraction(response, senderId),
  'mcp.request.cancel': async ({ requestId }, { senderId }) => {
    if (senderId) application.get('McpRuntimeService').cancelDesktopRequest(senderId, requestId)
  },
  // Legacy package launch preview resolution for trust confirmation.
  'mcp.package.get_resolved_config': async ({ serverId }) =>
    application.get('McpRuntimeService').getEffectivePackageLaunchConfig(serverId),
  // Background MCP task control & input_required verification.
  'mcp.task.cancel': async ({ taskId, sessionId }) =>
    application.get('McpTaskService').cancelTask(taskId, { sessionId }),
  'mcp.task.respond_input': async (input) => application.get('McpTaskService').respondToTaskInput(input),
  // MCP Events discovery and runner control.
  'mcp.events.list_catalog': async ({ serverId }) =>
    application.get('McpEventSubscriptionService').listCatalog(serverId),
  'mcp.events.pause_subscription': async ({ subscriptionId }) =>
    application.get('McpEventSubscriptionService').pauseSubscription(subscriptionId),
  'mcp.events.resume_subscription': async ({ subscriptionId }) =>
    application.get('McpEventSubscriptionService').resumeSubscription(subscriptionId),
  'mcp.events.delete_subscription': async ({ subscriptionId }) =>
    application.get('McpEventSubscriptionService').deleteSubscription(subscriptionId),
  'mcp.events.kill_all': async () => application.get('McpEventSubscriptionService').killAll()
}
