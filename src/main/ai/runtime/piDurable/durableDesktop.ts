import type { AgentChange, Storage } from '@earendil-works/pi-durable'

import { application } from '@application'
import { isGenUiToolName } from '@cherrystudio/gen-ui-protocol'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { readCoordinatedMaterialDeliveryTx } from '@data/services/assistantMaterials'
import { mcpServerService } from '@data/services/McpServerService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { providerService } from '@data/services/ProviderService'
import { ensureAgentDataDirectory } from '@main/ai/agents/agentDataDirectory'
import { resolveAgentCapabilities, resolveMountedMcpServers } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { assertScheduledReservationTx } from '@main/ai/agents/paScheduleAdmission'
import { PA_SCHEDULE_DELIVERY_TOOL } from '@main/ai/agents/paScheduleSettlement'
import { createTrustedTurn, mayDispatchScheduledWork } from '@main/ai/agentSession/paAccess'
import { buildMcpToolWireId } from '@main/ai/mcp/mcpToolId'
import { createCoordinatorTools } from '@main/ai/mcp/servers/coordinatorTools'
import { outboundMediaBudgetFor, upstreamBodyLimit } from '@main/ai/messages/outboundMediaBudget'
import { listBuiltinToolPolicies } from '@main/ai/toolApproval/builtinToolPolicy'
import { resolveKnowledgeBaseScope } from '@main/ai/utils/knowledgeScope'
import { assertOutsideManagedStorageMutation } from '@main/services/file'
import { autoDiscoverGitBash } from '@main/utils/commandResolver'
import { getPathFromEnvironment, getShellEnv } from '@main/utils/shellEnv'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { normalizePiDisabledToolId } from '@shared/ai/piBuiltinTools'
import { isMcpToolForcePromptBySource } from '@shared/ai/tools/mcpSourcePolicy'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import { isUniqueModelId } from '@shared/data/types/model'
import { formatGatewayModelId } from '@shared/utils/apiGateway'
import { getRawModelId } from '@shared/utils/model'

import { buildAgentMcpServers, warmAgentMcpToolCatalogs } from '../agentMcpServers'
import { prepareAgentSessionWorkspaceDirectory } from '../agentSessionWorkspace'
import { TerminalTools, terminalToolSchemas } from '../terminal/TerminalTools'
import type { AgentRuntimeConnectInput, AgentRuntimeEvent } from '../types'
import { coordinatorReminderHooks } from './coordinatorReminderHooks'
import { createDurableCoordinatorMcpAuthority } from './durableCoordinatorMcp'
import {
  COORDINATOR_TOOLS_EXTENSION,
  coordinatorToolRuntimeName,
  createDurableCoordinatorTools,
  type CoordinatorWorkApproval
} from './durableCoordinatorTools'
import { createDurableMcp } from './durableMcp'
import { createDurableMediaExtension, resolvePiDurableMediaPolicy } from './durableMediaExtension'
import { buildDurablePrompt, isCoordinatorSession } from './durablePrompt'
import type { DurableToolPolicy } from './durableRootToolAuthority'
import { type DurableSandbox, prepareDurableSandbox } from './durableSandbox'
import { withDurableShellTimeout } from './durableShellTimeout'
import { guardWorkspaceFileTools, isWorkspaceFileTool } from './durableWorkspaceWrites'
import {
  createPaObservationTools,
  currentPaScheduleObservationAllowed,
  PA_OBSERVATION_EXTENSION,
  PA_OBSERVATION_INSTRUCTIONS
} from './paObservationTools'
import {
  createPaScheduleDeliveryTools,
  currentPaScheduleNoticeAllowed,
  PA_SCHEDULE_DELIVERY_EXTENSION
} from './paScheduleDeliveryTools'
import {
  createPaScheduleStatusTool,
  PA_SCHEDULE_STATUS_EXTENSION,
  PA_SCHEDULE_STATUS_TOOL
} from './paScheduleStatusTool'
import { capturePiConnectionSnapshot } from './piConnectionSignature'
import { buildPiMcpToolName, isPiToolDisabled, resolvePiDisabledTools } from './piMcpExtension'
import { loadPiSdk } from './piSdk'
import { buildPiLoginPathPrefix, mergePiShellExecutionEnv } from './piShell'
import { taskRunResultHooks } from './taskRunResultHooks'

export async function prepareDurableDesktop(
  input: AgentRuntimeConnectInput,
  emit: (event: AgentRuntimeEvent) => void,
  root?: {
    contextId: string
    namespace: string
    getNativeRootThreadId?: () => string | undefined
    readSubmission?: Storage['submission']
  }
) {
  const namespace = root?.namespace
  const initializing = input.managedScheduleInitialization === true
  const waking = input.managedScheduleWake === true
  const restricted = initializing || waking
  if (!isUniqueModelId(input.modelId)) throw new Error('Provider model required')
  const discovery = await capturePiConnectionSnapshot(
    input.sessionId,
    input.agentId,
    input.modelId,
    input.knowledgeBaseIds
  )
  if (!restricted) await warmAgentMcpToolCatalogs(discovery.agent.mcps ?? [])
  const snapshot = await capturePiConnectionSnapshot(
    input.sessionId,
    input.agentId,
    input.modelId,
    input.knowledgeBaseIds
  )
  const { session, agent } = snapshot
  const getCoordinatorRootThreadId =
    !restricted && root?.getNativeRootThreadId && isCoordinatorSession(agent, session.id)
      ? root.getNativeRootThreadId
      : undefined
  const cwd = getSessionWorkingDirectory(session)
  if (!restricted) await prepareAgentSessionWorkspaceDirectory(session)
  let permissionMode = input.permissionModeOverride ?? agent.configuration?.permission_mode ?? 'default'
  const disabledNames = (owner: typeof agent) => {
    const configured = owner.disabledTools ?? []
    return resolveAgentCapabilities(owner).hostTools?.doctor
      ? [...configured, 'bash', 'powershell', ...Object.keys(terminalToolSchemas)]
      : configured
  }
  let disabled = new Set(disabledNames(agent).map(normalizePiDisabledToolId))
  const agentDataPath = restricted
    ? cwd
    : await ensureAgentDataDirectory(application.getPath('feature.agents.data'), agent.id)
  const mountedServers = resolveMountedMcpServers(agent, {
    browserEnabled: application.get('PreferenceService').get('app.browser.agent_control.enabled'),
    computerUseEnabled: application.get('PreferenceService').get('app.computer_use.agent_control.enabled'),
    channelLinked: snapshot.linkedChannel !== null
  })
  const projectRoot =
    getCoordinatorRootThreadId && personalAssistantService.getCoordinatorBinding(session.id)?.workspaceId
  const coordinatorTools = createCoordinatorTools()
  const workApprovals = new Map<string, CoordinatorWorkApproval>()
  // Normal sessions already register these two read tools on cherry-tools.
  const coordinatorToolNames = new Set(
    coordinatorTools
      .filter(({ name }) => getCoordinatorRootThreadId || (name !== 'session_search' && name !== 'session_read'))
      .map(({ name }) => coordinatorToolRuntimeName(name))
  )
  const mountedPolicies = listBuiltinToolPolicies({ mountedServers })
  const policies = (approval: string, enforce = false) =>
    new Set(
      mountedPolicies
        .filter((policy) => policy.approval === approval && (!enforce || policy.bypassApproval === 'enforce'))
        .map((policy) => buildPiMcpToolName(policy.serverName, policy.toolName))
        .filter((name) => getCoordinatorRootThreadId || !coordinatorToolNames.has(name))
    )
  const [
    native,
    tools,
    { NodeExecutionEnv },
    { BACKGROUND_CONTEXT },
    { createCodemodeExtension },
    { createToolSearchExtension },
    { CodemodeSandbox },
    images,
    pi,
    env
  ] = await Promise.all([
    import('@earendil-works/pi-durable'),
    import('@earendil-works/pi-durable/tools'),
    import('@earendil-works/pi-durable/env/node'),
    import('@earendil-works/chord/context'),
    import('@earendil-works/pi-durable/codemode'),
    import('@earendil-works/pi-durable/tool-search'),
    import('@earendil-works/pi-codemode'),
    import('@earendil-works/pi-durable/images/node'),
    loadPiSdk(),
    getShellEnv()
  ])
  const prompt = restricted
    ? { sections: [], childSections: [], skillPaths: [], instructions: null, inheritedInstructions: null }
    : await buildDurablePrompt(pi, {
        agent,
        coordinatorRoot: Boolean(getCoordinatorRootThreadId),
        cwd,
        workspaceType: session.workspace?.type,
        agentDataPath,
        effectiveLanguage: snapshot.effectiveLanguage,
        modelName: snapshot.model.name ?? snapshot.model.id,
        channelLinked: snapshot.linkedChannel !== null,
        genUiEnabled: application.get('PreferenceService').get('chat.gen_ui.enabled'),
        disabledTools: disabled,
        knowledgeBaseScope: resolveKnowledgeBaseScope(agent.knowledgeBaseIds, input.knowledgeBaseIds),
        skillPaths: snapshot.additionalSkillPaths,
        mcpInstructions: snapshot.mcpInstructions
      })
  const toolPolicy: DurableToolPolicy = {
    getInteractionState: () =>
      application.get('AgentSessionRuntimeService').getInteractionState(input.sessionId, root?.contextId),
    getPermissionMode: () => permissionMode,
    isDisabled: (name) => isPiToolDisabled(disabled, name, mcp.metadata.get(name))
  }
  const durableRoot =
    root?.getNativeRootThreadId && root.readSubmission
      ? {
          agentId: agent.id,
          sessionId: session.id,
          contextId: root.contextId,
          getNativeRootThreadId: root.getNativeRootThreadId,
          readSubmission: root.readSubmission
        }
      : undefined
  const servers = buildAgentMcpServers(
    session,
    agent,
    mountedServers,
    snapshot.mcpServerSnapshots,
    snapshot.linkedChannel,
    agentDataPath,
    input.knowledgeBaseIds,
    undefined,
    input.modelId,
    root?.contextId,
    restricted
  )
  const mcp = await createDurableMcp(servers, {
    reservedToolNames: coordinatorToolNames,
    coordinator: durableRoot && {
      root: durableRoot,
      policy: toolPolicy,
      coordinatorRoot: Boolean(getCoordinatorRootThreadId)
    },
    interactionContext: {
      sessionId: session.id,
      agentId: agent.id,
      topicId: buildAgentSessionTopicId(session.id)
    }
  })
  const shellEnv = mergePiShellExecutionEnv(env)
  const terminalTools = new TerminalTools(input.sessionId, cwd, shellEnv)
  let sandbox: DurableSandbox | undefined
  try {
    disabled = resolvePiDisabledTools(disabledNames(agent), mcp.metadata)
    if (!restricted)
      sandbox = await prepareDurableSandbox({
        overlay: resolveAgentCapabilities(agent).sandbox,
        sessionId: input.sessionId,
        cwd,
        agentDataPath,
        shellEnv
      })
    const { isDisabled } = toolPolicy
    const getExternalMcpApproval = (toolName: string): 'auto' | 'prompt' | undefined => {
      const meta = mcp.metadata.get(toolName)
      if (!meta) return undefined
      const snapshotServer = snapshot.mcpServerSnapshots.get(meta.serverName)
      if (!snapshotServer || snapshotServer.id !== meta.serverId) return undefined
      let server = snapshotServer
      try {
        server = mcpServerService.getById(snapshotServer.id)
      } catch {
        // Last-known policy: keep the snapshot's rule if the row is missing or unreadable mid-turn.
        server = snapshotServer
      }
      return isMcpToolForcePromptBySource(server, {
        id: buildMcpToolWireId({ serverId: server.id, serverName: server.name, toolName: meta.name }),
        name: meta.name
      })
        ? 'prompt'
        : 'auto'
    }
    const scheduledNoticeScope = projectRoot ? 'project' : getCoordinatorRootThreadId ? 'global' : 'work'
    const managed = input.managedSchedule
    const plan =
      managed && !restricted
        ? assertScheduledReservationTx(application.get('DbService').getDb(), session.id, managed.runId, managed).plan
        : undefined
    const approval = {
      sessionId: input.sessionId,
      workspacePath: cwd,
      agentDataPath,
      emit,
      ...toolPolicy,
      builtinRole: agent.configuration?.builtin_role,
      sandboxed: sandbox !== undefined,
      managedScheduleInitialization: initializing,
      managedScheduleWake: waking,
      getExternalMcpApproval,
      isBuiltinMcpTool(name: string) {
        const meta = mcp.metadata.get(name)
        const server = meta && servers[meta.serverName]
        return !!server && server.id === undefined && mountedServers.has(server.name)
      },
      additionalReadOnlyRoots: [...prompt.skillPaths, application.getPath('feature.agents.outputs')],
      autoApprovedTools: policies('auto'),
      approvalRequiredTools: policies('required'),
      nonBypassableApprovalTools: policies('required', true),
      delegationTools: policies('delegation'),
      ...(!restricted &&
        durableRoot && {
          canReadScheduleStatus: (name: string) =>
            name === PA_SCHEDULE_STATUS_TOOL && !!durableRoot.getNativeRootThreadId(),
          canUseScheduleObservation: () => currentPaScheduleObservationAllowed(durableRoot),
          canStageScheduleNotice: (name: string) =>
            name === PA_SCHEDULE_DELIVERY_TOOL && currentPaScheduleNoticeAllowed(scheduledNoticeScope, session.id)
        }),
      ...(managed &&
        durableRoot &&
        getCoordinatorRootThreadId && {
          canDispatchScheduledWork: (name: string) => {
            const tool =
              name === coordinatorToolRuntimeName('dispatch_work')
                ? 'dispatch_work'
                : name === coordinatorToolRuntimeName('coordinate_project')
                  ? 'coordinate_project'
                  : undefined
            const nativeRoot = durableRoot.getNativeRootThreadId()
            const active = application.getExisting('AgentSessionRuntimeService')?.inspect(input.sessionId)
            if (!nativeRoot || !tool || active?.status !== 'active' || !active.assistantMessageId) return false
            const tx = application.get('DbService').getDb()
            const run = agentTaskRunService.getManagedTurnRunTx(tx, input.sessionId, active.assistantMessageId)
            if (!run?.inputMessageId) return false
            const origin = createTrustedTurn({
              sessionId: input.sessionId,
              agentId: input.agentId,
              contextId: durableRoot.contextId,
              nativeRoot,
              turnRef: active.assistantMessageId,
              sourceRef: run.inputMessageId,
              headless: true,
              permission: durableRoot
            })
            return origin?.scheduledRun?.id === run.id && mayDispatchScheduledWork(tx, origin, tool)
          }
        }),
      ...(projectRoot &&
        !managed && {
          canDispatchProjectWork: (name: string) => {
            if (name !== coordinatorToolRuntimeName('dispatch_work')) return false
            const turn = application.get('AgentSessionRuntimeService').getLiveAssistantMessageId(session.id)
            const tx = application.get('DbService').getDb()
            const input = turn && readCoordinatedMaterialDeliveryTx(tx, session.id, turn)
            return !!input && !!personalAssistantService.readProjectHandoffTx(tx, session.id, input.id)
          }
        })
    }
    const registry = native.createRegistry()
    if (initializing) {
      if (!durableRoot) throw new Error('A scheduled observation requires a bound native root.')
      registry.install(createPaObservationTools(native, durableRoot, approval, 'initialize'))
    } else if (!waking) {
      const coding = tools.createCodingTools({ images: await images.createNodePhotonImages() })
      const workspaceAuthority =
        durableRoot &&
        !getCoordinatorRootThreadId &&
        createDurableCoordinatorMcpAuthority(native, { root: durableRoot, policy: toolPolicy })
      const guardWorkspaceTool = workspaceAuthority
        ? guardWorkspaceFileTools(
            cwd,
            application.getPath('app.temp'),
            workspaceAuthority.scope,
            assertOutsideManagedStorageMutation
          )
        : undefined
      const loginPath = getPathFromEnvironment(env)
      // The prefix appends the login PATH inside the command, past the sandbox's own PATH.
      const commandPrefix = buildPiLoginPathPrefix(sandbox ? await sandbox.trustedPath(loginPath) : loginPath)
      const bash = sandbox
        ? sandbox.wrapBash(withDurableShellTimeout(tools.createBashTool({ commandPrefix })))
        : terminalTools.bindDurable(
            withDurableShellTimeout(
              tools.createBashTool({ commandPrefix, background: terminalTools.durableBackground() })
            )
          )
      registry.install(
        native.defineExtension({
          ...coding,
          ...(workspaceAuthority && {
            hooks: [
              ...(coding.hooks ?? []),
              native.hook(native.ToolTask, {
                beforeTool: (call, api, context) =>
                  isWorkspaceFileTool(call.name) ? workspaceAuthority.beforeTool(call, api, context) : undefined
              })
            ]
          }),
          tools: [
            ...(coding.tools ?? [])
              .filter((tool) => tool.name !== 'bash')
              .map((tool) => (guardWorkspaceTool ? guardWorkspaceTool(tool) : tool)),
            bash,
            ...(process.platform === 'win32'
              ? [
                  sandbox
                    ? withDurableShellTimeout(tools.createPowerShellTool())
                    : terminalTools.bindDurable(withDurableShellTimeout(tools.createPowerShellTool()))
                ]
              : []),
            ...(sandbox || resolveAgentCapabilities(agent).hostTools?.doctor ? [] : await terminalTools.durableTools())
          ]
        })
      )
      registry.install(createCodemodeExtension({ sandbox: new CodemodeSandbox(), models: false }))
      registry.install(createToolSearchExtension())
      registry.install(mcp.extension)
      if (durableRoot && plan) {
        if (plan.sources.length)
          registry.install(
            createPaObservationTools(native, durableRoot, approval, plan.observeOnCreate ? 'compare' : 'read')
          )
        if (plan.delivery !== 'silent')
          registry.install(createPaScheduleDeliveryTools(native, durableRoot, approval, scheduledNoticeScope))
      } else if (durableRoot) {
        registry.install(createPaScheduleStatusTool(native, durableRoot))
      }
      if (durableRoot && getCoordinatorRootThreadId) {
        // Reserve the entire namespace, but expose only the directions this fixed root can use.
        const available = coordinatorTools.filter(({ name }) => {
          if (plan) {
            if (name === 'coordinate_project') return !projectRoot && !!plan.workspaceId
            if (name === 'send_to_user') return !projectRoot && plan.delivery !== 'silent'
            return name === 'list_work' || name === 'dispatch_work'
          }
          return projectRoot
            ? [
                'list_work',
                'dispatch_work',
                'reply',
                'send_to_user',
                'cancel_work',
                'session_search',
                'session_read'
              ].includes(name)
            : name !== 'reply'
        })
        registry.install(createDurableCoordinatorTools(native, durableRoot, approval, available, workApprovals))
      }
    }
    const desktopExtensionName = 'cherry.desktop'
    const childDesktopExtensionName = 'cherry.desktop-child'
    let activeProvider = snapshot.provider
    let activeModel = snapshot.model
    let mediaPolicy = resolvePiDurableMediaPolicy(activeProvider, activeModel)
    const rootGatewayModelId = () => {
      try {
        return formatGatewayModelId(activeProvider.id, getRawModelId(activeModel))
      } catch {
        return activeModel.id
      }
    }
    registry.install(
      createDurableMediaExtension({
        getRoutePolicy: (resolved) => {
          const piModel = resolved?.piModel
          if (!piModel || piModel.id === rootGatewayModelId()) return mediaPolicy
          const separator = piModel.id.indexOf(':')
          const providerId = separator > 0 ? piModel.id.slice(0, separator) : resolved.modelRef?.provider
          let childProvider = activeProvider
          if (providerId) {
            try {
              childProvider = providerService.getByProviderId(providerId)
            } catch {
              // Fall back to parent provider body limit when child provider lookup is unavailable.
            }
          }
          const bodyLimit = upstreamBodyLimit(childProvider)
          return {
            bodyLimit,
            budget: outboundMediaBudgetFor(bodyLimit, { id: piModel.id, name: piModel.name }),
            supportsImage: piModel.input.includes('image')
          }
        }
      })
    )
    if (!initializing) {
      registry.install(
        native.defineExtension({
          name: desktopExtensionName,
          sections: prompt.sections,
          ...(root?.getNativeRootThreadId && {
            hooks: [
              native.hook(
                native.GenerationTask,
                coordinatorReminderHooks(session.id, root.getNativeRootThreadId, root.contextId)
              )
            ]
          })
        })
      )
    }
    if (!restricted)
      registry.install(native.defineExtension({ name: childDesktopExtensionName, sections: prompt.childSections }))
    const taskResultExtensionName = 'cherry.task-result'
    if (!restricted && snapshot.taskRunResult) {
      registry.install(
        native.defineExtension({
          name: taskResultExtensionName,
          hooks: [native.hook(native.GenerationTask, taskRunResultHooks)]
        })
      )
    }
    if (namespace) {
      for (const extension of registry.snapshot().installed()) {
        registry.uninstall(extension)
        registry.install(native.defineExtension({ ...extension, name: `${namespace}/${extension.name}` }))
      }
    }
    const installed = registry.snapshot().installed()
    const rootDesktopName = namespace ? `${namespace}/${desktopExtensionName}` : desktopExtensionName
    const childDesktopName = namespace ? `${namespace}/${childDesktopExtensionName}` : childDesktopExtensionName
    const coordinatorToolsName = namespace ? `${namespace}/${COORDINATOR_TOOLS_EXTENSION}` : COORDINATOR_TOOLS_EXTENSION
    const taskResultName = namespace ? `${namespace}/${taskResultExtensionName}` : taskResultExtensionName
    const scheduleObservationName = namespace ? `${namespace}/${PA_OBSERVATION_EXTENSION}` : PA_OBSERVATION_EXTENSION
    const scheduleDeliveryName = namespace
      ? `${namespace}/${PA_SCHEDULE_DELIVERY_EXTENSION}`
      : PA_SCHEDULE_DELIVERY_EXTENSION
    const statusExtensionName = namespace
      ? `${namespace}/${PA_SCHEDULE_STATUS_EXTENSION}`
      : PA_SCHEDULE_STATUS_EXTENSION
    const rootOnlyExtensions = new Set([
      taskResultName,
      coordinatorToolsName,
      scheduleDeliveryName,
      scheduleObservationName,
      statusExtensionName
    ])
    const disabledTools = installed
      .flatMap((extension) => extension.tools ?? [])
      .filter((tool) => isDisabled(tool.name))
    const environment = new NodeExecutionEnv({
      cwd,
      shellPath: process.platform === 'win32' ? (autoDiscoverGitBash() ?? undefined) : undefined,
      // Per-call PATH overrides the SDK's inherited environment. Merge the complete PATH here.
      shellEnv
    })
    const rootExtensions = installed.filter((extension) => extension.name !== childDesktopName)
    const agentConfig: AgentChange = {
      extensions: rootExtensions,
      tools: restricted
        ? rootExtensions.flatMap((extension) => extension.tools ?? []).filter((tool) => !isDisabled(tool.name))
        : { remove: disabledTools },
      ...(restricted && { compaction: { enabled: false } }),
      cwd,
      instructions: initializing
        ? PA_OBSERVATION_INSTRUCTIONS
        : waking
          ? 'Read the internal scheduled run status. Reply with Acknowledged. Keep the status in this root.'
          : managed && getCoordinatorRootThreadId
            ? [
                prompt.instructions,
                'For this scheduled request, formulate work instructions from the saved instruction and use the upload labels shown by list_work.',
                'For direct work create a new default worker. For project coordination use the one authorized project shown by list_work.'
              ].join('\n')
            : prompt.instructions
    }
    // A child that inherits the parent's context answers its parent, not the task run.
    const inheritAgentConfig: AgentChange = {
      ...agentConfig,
      instructions: prompt.inheritedInstructions,
      extensions: rootExtensions.filter((extension) => !rootOnlyExtensions.has(extension.name))
    }
    const isGenUiTool = (name: string) => {
      const tool = mcp.metadata.get(name)
      return tool !== undefined && isGenUiToolName(tool.name, tool.serverId)
    }
    // An isolated child task's parent reads only its final text and never sees a drawn UI. A child that inherits
    // the parent's config keeps the tool, and piApprovalFacts denies its call instead.
    const childAgentConfig: AgentChange = {
      extensions: installed.filter(
        (extension) => extension.name !== rootDesktopName && !rootOnlyExtensions.has(extension.name)
      ),
      tools: {
        remove: installed
          .flatMap((extension) => extension.tools ?? [])
          .filter((tool) => isDisabled(tool.name) || isGenUiTool(tool.name))
      },
      cwd,
      instructions: null
    }
    return {
      coordinatorRoot: Boolean(getCoordinatorRootThreadId),
      workApprovals,
      snapshot,
      registry,
      agentConfig,
      inheritAgentConfig,
      childAgentConfig,
      mcp,
      environment,
      approval,
      async reconcile(next: AgentRuntimeConnectInput, active: boolean) {
        if (!isUniqueModelId(next.modelId)) throw new Error('Provider model required')
        const current = await capturePiConnectionSnapshot(
          next.sessionId,
          next.agentId,
          next.modelId,
          next.knowledgeBaseIds
        )
        activeProvider = current.provider
        activeModel = current.model
        mediaPolicy = resolvePiDurableMediaPolicy(activeProvider, activeModel)
        const names = resolvePiDisabledTools(disabledNames(current.agent), mcp.metadata)
        const mode = next.permissionModeOverride ?? current.agent.configuration?.permission_mode ?? 'default'
        // The approval gate reads the mode per tool call, so a change applies mid-turn from the next call.
        const permissionChanged = mode !== permissionMode
        permissionMode = mode
        disabled = active ? new Set([...disabled, ...names]) : names
        return { signature: current.signature, permissionChanged }
      },
      async close() {
        workApprovals.clear()
        try {
          await mcp.close()
          await environment.cleanup(BACKGROUND_CONTEXT)
        } finally {
          await Promise.all([terminalTools.close(), sandbox?.close()])
        }
      }
    }
  } catch (error) {
    try {
      await mcp.close()
    } finally {
      await Promise.all([terminalTools.close(), sandbox?.close()])
    }
    throw error
  }
}
