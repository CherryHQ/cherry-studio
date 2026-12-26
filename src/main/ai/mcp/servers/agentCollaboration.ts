import path from 'path'

import type { CallToolResult, McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { AgentSessionDeliveryRoutingError, agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceEnvironmentService } from '@data/services/AgentWorkspaceEnvironmentService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { conversationEvidence } from '@main/ai/messages/conversationEvidence'
import { findPersistedToolOutput } from '@main/ai/messages/persistedToolOutput'
import { readConversation, type ReadConversationInput } from '@main/ai/messages/readConversation'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { AGENT_LIST_TOOL_NAME } from '@main/services/plugins/builtinAgentPlugins'
import {
  AGENT_DELEGATE_TOOL_NAME,
  DELEGATION_CANCEL_TOOL_NAME,
  AgentSessionDeliveryStatusSchema,
  SESSION_CREATE_TOOL_NAME,
  SESSION_DELIVERIES_TOOL_NAME,
  SESSION_LIST_TOOL_NAME,
  SESSION_READ_TOOL_NAME,
  SESSION_RENAME_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
  SESSION_SEND_TOOL_NAME
} from '@shared/ai/agentSessionDelivery'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { isProtectedBuiltinAgentRole } from '@shared/ai/builtinAgent'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'

import type { AutonomyToolsContext } from './cherryAutonomyTools'
import { assertCurrentSessionIdentity } from './sessionIdentity'

const SessionListInputSchema = z.object({
  agent_id: z.string().optional().describe('Optional Agent id filter.'),
  cursor: z.string().optional().describe('Opaque cursor returned by the previous page.'),
  limit: z.number().optional().describe('Maximum Sessions to return (default 50, max 100).')
})

const SessionSearchInputSchema = z.object({
  query: z.string().max(4096).describe('Natural-language or keyword query, ranked by lexical relevance.'),
  agent_id: z.string().optional().describe('Optional Agent id filter.'),
  limit: z.number().optional().describe('Maximum Sessions to return (default 20, max 100).')
})

const SessionReadInputSchema = z.strictObject({
  session_id: z.string().min(1).describe('Chat topic, Agent Session, or temporary conversation id.'),
  cursor: z.string().optional().describe('Opaque cursor returned by the previous page.'),
  limit: z.number().int().positive().optional().describe('Maximum messages to return.'),
  node_id: z.string().optional().describe('Topic branch endpoint message id.'),
  include_siblings: z.boolean().optional().describe('Include sibling replies for topic messages.'),
  message_id: z.string().min(1).optional().describe('Read one exact message in the conversation.'),
  tool_call_id: z.string().min(1).optional().describe('Restore the persisted output for message_id tool call.')
})

const SessionDeliveriesInputSchema = z.object({
  direction: z.enum(['incoming', 'outgoing']).optional(),
  request_id: z.string().optional().describe('Optional request id; correlated results are included.'),
  status: AgentSessionDeliveryStatusSchema.optional(),
  limit: z.number().optional().describe('Maximum deliveries to return (default 20, max 100).')
})

const SessionRenameInputSchema = z.strictObject({
  title: z.string().trim().min(1).max(255).describe('New Session title (1–255 characters).'),
  session_id: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Target Agent Session id, including another Agent’s Session. Omit to rename the current Session.')
})

const SessionCreateInputSchema = z.object({
  message: z.string().describe('First message for the new Session.'),
  title: z.string().max(255).optional().describe('Optional Session title.'),
  target_agent_id: z.string().optional().describe('Optional target Agent id.'),
  workspace_id: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Existing user workspace id; the Session starts in its project root. Cannot be combined with cwd.'),
  cwd: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'Absolute path of the working directory. Must be the root of an existing project or active worktree, not a subdirectory. Cannot be combined with workspace_id.'
    )
})

const AgentDelegateInputSchema = z.strictObject({
  target_agent_id: z.string().trim().min(1).describe('Enabled local Agent id from agent_list.'),
  message: z.string().trim().min(1).describe('Task to delegate to the local Agent.'),
  title: z.string().trim().max(255).optional().describe('Optional task title.'),
  workspace_id: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'Existing user workspace id. Omit to use the current project; without a user project, create a fresh managed workspace.'
    )
})

const SessionSendInputSchema = z.object({
  target_session_id: z.string().describe('Target sessionId returned by session_list or delivery sender.'),
  message: z.string().describe('Message for the target Agent.'),
  reply: z
    .enum(['none', 'completion'])
    .optional()
    .describe('completion returns one asynchronous terminal result in a separate turn.')
})

type SessionToolAccess = 'interactive' | 'inspect' | 'cancel-own'

function assertSessionToolsAuthorized(ctx: AutonomyToolsContext, access: SessionToolAccess): void {
  const interaction = application.get('AgentSessionRuntimeService').getInteractionState(ctx.sessionId, ctx.contextId)
  if (
    interaction.currentTurn === 'headless' &&
    (access === 'inspect' || (access === 'cancel-own' && !interaction.readonlyEventTurn))
  ) {
    return
  }
  if (interaction.currentTurn === 'headless' || interaction.userResponse === 'unavailable') {
    throw new AgentSessionDeliveryRoutingError(
      'SESSION_TOOL_FORBIDDEN',
      'Cross-Session discovery and delegation require an interactive user turn and are denied in delivery-, channel-, or scheduled-triggered turns. The call did not run; do not retry it in this turn. If this turn was started by a delivery with reply policy "completion", your final assistant output is returned to the sender automatically — write your answer as normal output instead.'
    )
  }
}

/** Session tools share the sender gates; routing failures keep a machine-readable code for the model. */
async function runSessionTool(
  ctx: AutonomyToolsContext,
  run: () => CallToolResult | Promise<CallToolResult>,
  access: SessionToolAccess = 'interactive'
): Promise<CallToolResult> {
  try {
    assertCurrentSessionIdentity(ctx)
    assertSessionToolsAuthorized(ctx, access)
    return await run()
  } catch (error) {
    if (!(error instanceof AgentSessionDeliveryRoutingError)) throw error
    return {
      content: [
        { type: 'text', text: JSON.stringify({ ok: false, error: { code: error.code, message: error.message } }) }
      ],
      isError: true
    }
  }
}

function clampLimit(limit: number | undefined, fallback: number): number {
  return limit === undefined ? fallback : Math.min(Math.max(Math.trunc(limit), 1), 100)
}

function listSessions(ctx: AutonomyToolsContext, args: z.output<typeof SessionListInputSchema>): CallToolResult {
  const agentId = args.agent_id?.trim() || undefined
  const cursor = args.cursor?.trim() || undefined
  const page = agentSessionService.listAddressableByCursor({ agentId, cursor, limit: clampLimit(args.limit, 50) })
  const sessions = page.items.map((session) => ({
    ...session,
    isCurrent: session.sessionId === ctx.sessionId
  }))
  return {
    content: [{ type: 'text', text: JSON.stringify({ sessions, nextCursor: page.nextCursor }) }]
  }
}

function listAgents(): CallToolResult {
  const agents = agentService
    .listAgents()
    .agents.filter((agent) => agent.type !== 'local' || agent.localRuntime?.enabled)
    .map((agent) => ({
      id: agent.id,
      name: agent.name,
      emoji: agent.configuration?.avatar ?? '',
      description: agent.description ?? '',
      model: agent.model,
      readOnly: isProtectedBuiltinAgentRole(agent.configuration?.builtin_role),
      runtime: {
        type: agent.type,
        available: runtimeDriverRegistry.getAgentSessionDriver(agent.type) !== undefined
      },
      ...(agent.type === 'local' ? { readiness: 'unchecked' } : { modelConfigured: agent.model !== null })
    }))
  return { content: [{ type: 'text', text: JSON.stringify({ agents }) }] }
}

function renameSession(ctx: AutonomyToolsContext, args: z.output<typeof SessionRenameInputSchema>): CallToolResult {
  const sessionId = args.session_id ?? ctx.sessionId
  const updated = agentSessionService.update(sessionId, { name: args.title })
  return {
    content: [{ type: 'text', text: JSON.stringify({ sessionId: updated.id, sessionName: updated.name }) }]
  }
}

function searchSessions(ctx: AutonomyToolsContext, args: z.output<typeof SessionSearchInputSchema>): CallToolResult {
  const query = args.query.trim()
  if (!query) throw new Error("'query' is required")
  const agentId = args.agent_id?.trim() || undefined
  const limit = clampLimit(args.limit, 20)
  const matches = agentSessionMessageService.searchRanked({ q: query, limit, agentId, addressableOnly: true })
  const sessions = new Map<
    string,
    {
      agentId?: string
      agentName?: string
      sessionId: string
      sessionName: string
      isCurrent: boolean
      matches: Array<{ messageId: string; snippet: string; createdAt: string }>
      metadataMatches: Array<{ field: 'name' | 'description'; snippet: string }>
    }
  >()
  for (const match of matches) {
    const candidate = sessions.get(match.sessionId) ?? {
      agentId: match.agentId,
      agentName: match.agentName,
      sessionId: match.sessionId,
      sessionName: match.sessionName,
      isCurrent: match.sessionId === ctx.sessionId,
      matches: [],
      metadataMatches: []
    }
    candidate.matches.push({ messageId: match.messageId, snippet: match.snippet, createdAt: match.createdAt })
    sessions.set(match.sessionId, candidate)
  }
  for (const result of agentSessionService.searchWithMetadataEvidence({
    q: query,
    limit,
    agentId,
    addressableOnly: true
  })) {
    const match = result.item
    const existing = sessions.get(match.id)
    if (existing) {
      existing.metadataMatches.push(...result.matches)
      continue
    }
    if (sessions.size >= limit) continue
    sessions.set(match.id, {
      agentId: match.target.agentId ?? undefined,
      agentName: match.subtitle,
      sessionId: match.id,
      sessionName: match.title,
      isCurrent: match.id === ctx.sessionId,
      matches: [],
      metadataMatches: result.matches
    })
  }
  return { content: [{ type: 'text', text: JSON.stringify({ sessions: [...sessions.values()] }) }] }
}

async function readSession(args: z.output<typeof SessionReadInputSchema>): Promise<CallToolResult> {
  const sessionId = args.session_id.trim()
  if (args.tool_call_id && !args.message_id) {
    throw new Error("'tool_call_id' requires 'message_id'")
  }

  const readInput: ReadConversationInput = {
    sessionId,
    cursor: args.cursor,
    limit: args.limit,
    nodeId: args.node_id,
    includeSiblings: args.include_siblings,
    messageId: args.message_id
  }
  const conversation = conversationEvidence(readConversation(readInput))
  if (args.tool_call_id && args.message_id) {
    const topicId = conversation.source === 'agent' ? buildAgentSessionTopicId(sessionId) : sessionId
    const toolResult = await findPersistedToolOutput(topicId, args.message_id, args.tool_call_id)
    return { content: [{ type: 'text', text: JSON.stringify({ ...conversation, toolResult }) }] }
  }
  return { content: [{ type: 'text', text: JSON.stringify(conversation) }] }
}

function listSessionDeliveries(
  ctx: AutonomyToolsContext,
  args: z.output<typeof SessionDeliveriesInputSchema>
): CallToolResult {
  const deliveries = agentSessionMessageService
    .listSessionDeliveries({
      sessionId: ctx.sessionId,
      direction: args.direction ?? 'incoming',
      requestId: args.request_id?.trim(),
      status: args.status,
      limit: clampLimit(args.limit, 20)
    })
    .flatMap((message) =>
      message.delivery
        ? [
            {
              id: message.id,
              envelope: message.delivery,
              content: (message.data.parts ?? [])
                .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
                .map((part) => part.text)
                .join('\n')
            }
          ]
        : []
    )
  return { content: [{ type: 'text', text: JSON.stringify({ deliveries }) }] }
}

function activeEnvironmentId(
  session: Pick<AgentSessionEntity, 'workspaceId' | 'environmentId' | 'environment'> | null | undefined,
  expectedWorkspaceId: string
): string | undefined {
  if (!session?.environmentId || session.workspaceId !== expectedWorkspaceId) return undefined
  if (session.environment && session.environment.releasedAt !== null) return undefined
  return session.environmentId
}

function resolveInheritedCallerWorkspace(ctx: AutonomyToolsContext): {
  workspace: AgentSessionWorkspaceSource
  environmentId?: string
} {
  if (ctx.workspaceSource.type !== AGENT_WORKSPACE_TYPE.USER) {
    return { workspace: ctx.workspaceSource }
  }
  const caller = agentSessionService.getById(ctx.sessionId)
  const environmentId = activeEnvironmentId(caller, ctx.workspaceSource.workspaceId)
  return {
    workspace: ctx.workspaceSource,
    ...(environmentId ? { environmentId } : {})
  }
}

function resolveWorkspaceForNewSession(
  ctx: AutonomyToolsContext,
  targetAgentId: string | undefined
): { workspace: AgentSessionWorkspaceSource; environmentId?: string } {
  if (!targetAgentId || targetAgentId === ctx.agentId) return resolveInheritedCallerWorkspace(ctx)
  // Match a human opening the target Agent: continue that Agent's own last workspace.
  const latest = agentSessionService.getLatestActive({ agentId: targetAgentId })
  if (!latest) return resolveInheritedCallerWorkspace(ctx)
  if (latest.workspace.type !== AGENT_WORKSPACE_TYPE.USER) {
    return { workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM } }
  }
  const environmentId = activeEnvironmentId(latest, latest.workspaceId)
  return {
    workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: latest.workspaceId },
    ...(environmentId ? { environmentId } : {})
  }
}

/** Resolves the caller's explicit directory choice; a miss fails instead of landing in a default workspace. */
function resolveExplicitWorkspace(
  args: Pick<z.output<typeof SessionCreateInputSchema>, 'workspace_id' | 'cwd'>
): { workspace: AgentSessionWorkspaceSource; environmentId?: string } | undefined {
  const { workspace_id: workspaceId, cwd } = args
  if (workspaceId !== undefined && cwd !== undefined) {
    throw new Error("Provide either 'workspace_id' or 'cwd', not both")
  }
  if (workspaceId !== undefined) {
    try {
      agentWorkspaceService.getById(workspaceId)
    } catch (error) {
      if (!isDataApiError(error) || error.code !== ErrorCode.NOT_FOUND) throw error
      throw new AgentSessionDeliveryRoutingError(
        'TARGET_WORKSPACE_NOT_FOUND',
        `User workspace not found: ${workspaceId}. No Session was created.`
      )
    }
    return { workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId } }
  }
  if (cwd === undefined) return undefined
  if (!path.isAbsolute(cwd)) throw new Error("'cwd' must be an absolute path")
  const target = agentWorkspaceEnvironmentService.findSessionTargetByDirectory(cwd)
  if (!target) {
    throw new AgentSessionDeliveryRoutingError(
      'TARGET_WORKSPACE_NOT_FOUND',
      `No project or active worktree is rooted at ${cwd}. No Session was created. Use a project root, or ask the user to add this folder as a project.`
    )
  }
  return {
    workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: target.workspaceId },
    ...(target.environmentId ? { environmentId: target.environmentId } : {})
  }
}

function delegateAgent(ctx: AutonomyToolsContext, args: z.output<typeof AgentDelegateInputSchema>): CallToolResult {
  const target = agentService.getAgent(args.target_agent_id)
  if (!target || target.type !== 'local' || !target.localRuntime?.enabled) {
    throw new Error('Delegation requires an enabled local Agent from Agent Services')
  }
  if (!runtimeDriverRegistry.getAgentSessionDriver(target.type)) {
    throw new Error('The target Agent runtime is unavailable')
  }
  const created = application.get('AgentSessionDeliveryService').acceptWithNewSession({
    delegation: true,
    senderAgentId: ctx.agentId,
    senderSessionId: ctx.sessionId,
    targetAgentId: target.id,
    sessionName: args.title ?? '',
    workspace: args.workspace_id
      ? { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: args.workspace_id }
      : ctx.workspaceSource,
    content: args.message
  })
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: true,
          agentId: created.session.agentId,
          sessionId: created.session.id,
          requestId: created.message.id,
          workspace: created.session.workspace,
          delivery: created.message.delivery
        })
      }
    ]
  }
}

function createSession(ctx: AutonomyToolsContext, args: z.output<typeof SessionCreateInputSchema>): CallToolResult {
  const content = args.message.trim()
  const title = args.title?.trim() ?? ''
  if (!content) throw new Error("'message' is required")

  let targetAgentId: string | undefined
  if (args.target_agent_id !== undefined) {
    targetAgentId = args.target_agent_id.trim()
    if (!targetAgentId) throw new Error("'target_agent_id' must be a non-empty string")
    if (!agentService.getAgent(targetAgentId)) {
      throw new AgentSessionDeliveryRoutingError('TARGET_AGENT_DELETED', `Target Agent not found: ${targetAgentId}`)
    }
  }

  const { workspace, environmentId } =
    resolveExplicitWorkspace(args) ?? resolveWorkspaceForNewSession(ctx, targetAgentId)
  const created = application.get('AgentSessionDeliveryService').acceptWithNewSession({
    senderAgentId: ctx.agentId,
    senderSessionId: ctx.sessionId,
    sessionName: title,
    workspace,
    content,
    ...(environmentId ? { environmentId } : {}),
    ...(targetAgentId ? { targetAgentId } : {})
  })
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: true,
          agentId: created.session.agentId,
          sessionId: created.session.id,
          requestId: created.message.id,
          delivery: created.message.delivery
        })
      }
    ]
  }
}

function sendSessionMessage(ctx: AutonomyToolsContext, args: z.output<typeof SessionSendInputSchema>): CallToolResult {
  const receiverSessionId = args.target_session_id.trim()
  const content = args.message.trim()
  if (!receiverSessionId) throw new Error("'target_session_id' is required")
  if (!content) throw new Error("'message' is required")

  const accepted = application.get('AgentSessionDeliveryService').accept({
    senderAgentId: ctx.agentId,
    senderSessionId: ctx.sessionId,
    receiverSessionId,
    content,
    replyPolicy: args.reply ?? 'none'
  })
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: true,
          requestId: accepted.id,
          status: 'accepted',
          delivery: accepted.delivery
        })
      }
    ]
  }
}

export function registerAgentCollaboration(server: McpServer, ctx: AutonomyToolsContext) {
  server.registerTool(
    SESSION_LIST_TOOL_NAME,
    {
      title: 'List sessions',
      description:
        'List active Cherry Agent Sessions that can receive a message. Returns both agentId and sessionId for every address.',
      inputSchema: SessionListInputSchema
    },
    (args) => runSessionTool(ctx, () => listSessions(ctx, args))
  )
  server.registerTool(
    AGENT_LIST_TOOL_NAME,
    {
      title: 'List agents',
      description: 'List available Cherry Agents with their public identity and runtime readiness.',
      inputSchema: z.object({})
    },
    () => runSessionTool(ctx, listAgents, 'inspect')
  )
  server.registerTool(
    SESSION_SEARCH_TOOL_NAME,
    {
      title: 'Search sessions',
      description: 'Search visible Cherry Agent Sessions by metadata and message evidence.',
      inputSchema: SessionSearchInputSchema
    },
    (args) => runSessionTool(ctx, () => searchSessions(ctx, args))
  )
  server.registerTool(
    SESSION_READ_TOOL_NAME,
    {
      title: 'Read session',
      description:
        'Read messages from a Chat topic, Agent Session, or temp chat. Use message_id for one message; attachments are omitted.',
      inputSchema: SessionReadInputSchema
    },
    (args) => runSessionTool(ctx, () => readSession(args))
  )
  server.registerTool(
    SESSION_RENAME_TOOL_NAME,
    {
      title: 'Rename session',
      description:
        'Rename the current Agent Session, or another Agent Session by id. The title is protected from automatic renaming.',
      inputSchema: SessionRenameInputSchema
    },
    (args) => runSessionTool(ctx, () => renameSession(ctx, args))
  )
  server.registerTool(
    SESSION_CREATE_TOOL_NAME,
    {
      title: 'Create session',
      description:
        "Create a Session and send its first message. Omit target_agent_id for this Agent; it inherits the current workspace. With target_agent_id, the Session uses that Agent's own most recent workspace, falling back to the current workspace when the Agent has no Session. Set workspace_id or cwd to choose the working directory instead; do so when the message uses relative paths.",
      inputSchema: SessionCreateInputSchema
    },
    (args) => runSessionTool(ctx, () => createSession(ctx, args))
  )
  server.registerTool(
    DELEGATION_CANCEL_TOOL_NAME,
    {
      title: 'Cancel delegation',
      description:
        'Cancel one delegated task owned by this Session, using its requestId. Stopping a parent reply does not cancel its tasks.',
      inputSchema: z.strictObject({ request_id: z.string().trim().min(1) })
    },
    (args) =>
      runSessionTool(
        ctx,
        async () => {
          await application.get('AgentDelegationService').cancel(ctx.sessionId, args.request_id)
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, requestId: args.request_id }) }] }
        },
        'cancel-own'
      )
  )
  server.registerTool(
    AGENT_DELEGATE_TOOL_NAME,
    {
      title: 'Delegate to agent',
      description:
        'Delegate a project task to an enabled local Agent in a new dedicated Session. Uses the current project unless workspace_id is provided. Returns a durable request immediately; one terminal result arrives asynchronously. Runtime availability does not prove CLI authentication or model access.',
      inputSchema: AgentDelegateInputSchema
    },
    (args) => runSessionTool(ctx, () => delegateAgent(ctx, args))
  )
  server.registerTool(
    SESSION_DELIVERIES_TOOL_NAME,
    {
      title: 'View session deliveries',
      description: 'Inspect durable incoming or outgoing cross-Session requests, results, and delivery state.',
      inputSchema: SessionDeliveriesInputSchema
    },
    (args) => runSessionTool(ctx, () => listSessionDeliveries(ctx, args), 'inspect')
  )
  server.registerTool(
    SESSION_SEND_TOOL_NAME,
    {
      title: 'Send to session',
      description:
        'Send a durable message to another Agent Session. Sender identity is injected by the runtime and cannot be set.',
      inputSchema: SessionSendInputSchema
    },
    (args) => runSessionTool(ctx, () => sendSessionMessage(ctx, args))
  )
}
