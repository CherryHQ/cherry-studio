import path from 'node:path'

import type { AgentChange, Extension } from '@earendil-works/pi-durable'
import type { BashToolOptions } from '@earendil-works/pi-durable/tools'

import { application } from '@application'
import { isGenUiToolName } from '@cherrystudio/gen-ui-protocol'
import { providerService } from '@data/services/ProviderService'
import { ensureAgentDataDirectory } from '@main/ai/agents/agentDataDirectory'
import { resolveAgentCapabilities } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { getBuiltinAgentPluginDirectory } from '@main/ai/agents/builtin/BuiltinAgentProvisioner'
import { formatShellTaskCompletionNotice, type ShellClaimToken } from '@main/ai/agentSession/shellCompletion'
import {
  declaredUpstreamBodyLimit,
  outboundMediaBudgetFor,
  upstreamBodyLimit
} from '@main/ai/messages/outboundMediaBudget'
import { findShownFileTasksPlan } from '@main/ai/messages/shownFileTasksPlan'
import { noteFileTasksCall } from '@main/ai/newUserGuide/fileTasksOutcome'
import { type FileTasksCall, namesFileTasksScript } from '@main/ai/toolApproval/commandPolicy'
import { type ContentRuleCall, findContentQuestion } from '@main/ai/toolApproval/contentRule'
import { resolveKnowledgeBaseScope } from '@main/ai/utils/knowledgeScope'
import { terminalConversationId } from '@main/services/terminal/contracts'
import { mergePathPrefixes } from '@main/utils/binaryEnv'
import { autoDiscoverGitBash } from '@main/utils/commandResolver'
import { getPathFromEnvironment, getShellEnv } from '@main/utils/shellEnv'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { normalizePiDisabledToolId } from '@shared/ai/piBuiltinTools'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import { isUniqueModelId } from '@shared/data/types/model'
import { formatGatewayModelId } from '@shared/utils/apiGateway'
import { getRawModelId } from '@shared/utils/model'

import { buildAgentMcpServers } from '../agentMcpServers'
import { prepareAgentSessionWorkspaceDirectory } from '../agentSessionWorkspace'
import { TerminalTools, terminalToolSchemas } from '../terminal/TerminalTools'
import type { AgentRuntimeConnectInput } from '../types'
import { createDurableMcp } from './durableMcp'
import { createDurableMediaExtension, resolvePiDurableMediaPolicy } from './durableMediaExtension'
import { buildDurablePrompt } from './durablePrompt'
import { type DurableSandbox, prepareDurableSandbox } from './durableSandbox'
import { withDurableShellTimeout } from './durableShellTimeout'
import { capturePiConnectionSnapshot } from './piConnectionSignature'
import { isPiToolDisabled, resolvePiDisabledTools } from './piMcpExtension'
import { loadPiSdk } from './piSdk'
import { buildPiBashOptions, mergePiShellExecutionEnv } from './piShell'
import { PI_SHELL_TIMEOUT_SECONDS } from './piShellTimeout'
import { taskRunResultHooks } from './taskRunResultHooks'

export async function createDurableCodemodeTasksExtension() {
  const [{ defineExtension }, { createCodemodeExtension }, { CodemodeSandbox }] = await Promise.all([
    import('@earendil-works/pi-durable'),
    import('@earendil-works/pi-durable/codemode'),
    import('@earendil-works/pi-codemode')
  ])
  const tasks = createCodemodeExtension({ sandbox: new CodemodeSandbox(), models: false }).tasks
  return defineExtension({
    name: 'cherry.codemode-tasks',
    ...(tasks ? { tasks } : {})
  })
}

export async function prepareDurableDesktop(
  input: AgentRuntimeConnectInput,
  root?: { contextId: string; namespace: string; getRootThreadId?: () => string | undefined }
) {
  const namespace = root?.namespace
  if (!isUniqueModelId(input.modelId)) throw new Error('Provider model required')
  const snapshot = await capturePiConnectionSnapshot(
    input.sessionId,
    input.agentId,
    input.modelId,
    input.knowledgeBaseIds,
    true
  )
  const { session, agent } = snapshot
  const cwd = getSessionWorkingDirectory(session)
  await prepareAgentSessionWorkspaceDirectory(session)
  let permissionMode = input.permissionModeOverride ?? agent.configuration?.permission_mode ?? 'default'
  const disabledNames = (owner: typeof agent) => {
    const configured = owner.disabledTools ?? []
    return resolveAgentCapabilities(owner).hostTools?.doctor
      ? [...configured, 'bash', 'powershell', ...Object.keys(terminalToolSchemas)]
      : configured
  }
  let disabled = new Set(disabledNames(agent).map(normalizePiDisabledToolId))
  const agentDataPath = await ensureAgentDataDirectory(application.getPath('feature.agents.data'), agent.id)
  const builtin = snapshot.builtinMcp
  const mountedServers = builtin.mounted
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
    import('@earendil-works/pi-durable/images/pi-images/node'),
    loadPiSdk(),
    getShellEnv()
  ])
  const prompt = await buildDurablePrompt(pi, {
    agent,
    cwd,
    workspaceType: session.workspace?.type,
    agentDataPath,
    effectiveLanguage: snapshot.effectiveLanguage,
    modelName: snapshot.model.name ?? snapshot.model.id,
    channelLinked: snapshot.linkedChannel !== null,
    builtin,
    genUiEnabled: builtin.exposure.genUiEnabled,
    disabledTools: disabled,
    knowledgeBaseScope: resolveKnowledgeBaseScope(agent.knowledgeBaseIds, input.knowledgeBaseIds),
    skillPaths: snapshot.additionalSkillPaths,
    withoutWorkspaceText: snapshot.withoutWorkspaceText,
    mcpInstructions: snapshot.mcpInstructions
  })
  let desktopReady = false
  let pendingMcpUpdate: Extension | undefined
  let applyMcpExtension: ((extension: Extension) => void) | undefined
  const mcp = await createDurableMcp(
    buildAgentMcpServers(
      session,
      agent,
      mountedServers,
      snapshot.mcpServerSnapshots,
      snapshot.linkedChannel,
      agentDataPath,
      input.knowledgeBaseIds,
      builtin.notification,
      input.modelId,
      root?.contextId,
      prompt.mcpGuidance,
      builtin,
      undefined,
      prompt.mcpGuidanceByServer
    ),
    {
      interactionContext: {
        sessionId: session.id,
        agentId: agent.id,
        topicId: buildAgentSessionTopicId(session.id)
      },
      pendingServerIds: snapshot.pendingMcpServerIds,
      warmPromises: snapshot.mcpWarmPromises,
      shouldHideDynamicTool: (name, target) => isPiToolDisabled(disabled, name, target),
      onUpdate: (extension) => {
        if (desktopReady && applyMcpExtension) applyMcpExtension(extension)
        else pendingMcpUpdate = extension
      }
    }
  )
  const assistantPlugins =
    agent.configuration?.builtin_role === BUILTIN_AGENT_ROLE.ASSISTANT
      ? getBuiltinAgentPluginDirectory(BUILTIN_AGENT_ROLE.ASSISTANT)
      : undefined
  const fileTasksSkill = assistantPlugins && path.join(assistantPlugins, 'skills/cherry-file-tasks')
  const shellEnv = {
    ...mergePiShellExecutionEnv(env),
    // Read by the script of the `cherry-file-tasks` skill.
    ...(assistantPlugins
      ? {
          CHERRY_STUDIO_AGENT_DATA_DIR: agentDataPath,
          CHERRY_STUDIO_DOWNLOADS_DIR: application.getPath('sys.downloads'),
          CHERRY_STUDIO_USER_DATA_DIR: application.getPath('app.userdata')
        }
      : {})
  }
  // The script runs on the bundled Bun, because a mise shim first runs what a mise.toml in the folder names.
  const fileTasksPath = Object.fromEntries(
    Object.entries(mergePathPrefixes(shellEnv, [application.getPath('cherry.bin')])).filter(
      ([key]) => key.toLowerCase() === 'path'
    )
  )
  const withFileTasksPath = (options: BashToolOptions): BashToolOptions =>
    assistantPlugins
      ? {
          ...options,
          async prepare(execution, api, context) {
            await options.prepare?.(execution, api, context)
            if (namesFileTasksScript(execution.command)) Object.assign(execution.env, fileTasksPath)
          }
        }
      : options
  const terminalTools = new TerminalTools(input.sessionId, cwd, shellEnv)
  let sandbox: DurableSandbox | undefined
  try {
    disabled = resolvePiDisabledTools(disabledNames(agent), mcp.metadata)
    sandbox = await prepareDurableSandbox({
      overlay: resolveAgentCapabilities(agent).sandbox,
      sessionId: input.sessionId,
      cwd,
      agentDataPath,
      shellEnv
    })
    const isDisabled = (name: string) => isPiToolDisabled(disabled, name, mcp.metadata.get(name))
    const registry = native.createRegistry()
    const coding = tools.createCodingTools({ images: await images.createNodePiImages() })
    const loginPath = getPathFromEnvironment(env)
    // The prefix appends the login PATH inside the command, past the sandbox's own PATH.
    const bashOptions = withFileTasksPath(
      buildPiBashOptions(sandbox ? await sandbox.trustedPath(loginPath) : loginPath)
    )
    const canManage = () =>
      !sandbox &&
      !resolveAgentCapabilities(agent).hostTools?.doctor &&
      !['shell_task_list', 'shell_task_read', 'shell_task_stop'].some(isDisabled)
    const resolveShellWakeup = (call: { thread: string; toolCallId?: string }) => {
      if (!canManage() || !root?.contextId || !call.toolCallId) return undefined
      const rootThreadId = root.getRootThreadId?.()
      if (!rootThreadId || call.thread !== rootThreadId) return undefined
      const replyId = application
        .get('AgentSessionRuntimeService')
        .resolveOriginatingReplyId?.(input.sessionId, root.contextId, call.toolCallId)
      if (!replyId) return undefined
      return {
        sessionId: terminalConversationId.parse(input.sessionId),
        contextId: root.contextId,
        nativeThreadId: call.thread,
        replyId,
        toolCallId: call.toolCallId
      }
    }
    const bash = sandbox
      ? sandbox.wrapBash(withDurableShellTimeout(tools.createBashTool(bashOptions)))
      : terminalTools.bindDurable(
          withDurableShellTimeout(
            tools.createBashTool({
              ...bashOptions,
              background: terminalTools.durableBackground(
                () => (canManage() ? PI_SHELL_TIMEOUT_SECONDS : undefined),
                resolveShellWakeup
              )
            }),
            canManage
          )
        )
    registry.install(
      native.defineExtension({
        ...coding,
        tools: [
          ...(coding.tools ?? []).filter((tool) => tool.name !== 'bash'),
          bash,
          ...(process.platform === 'win32'
            ? [
                sandbox
                  ? withDurableShellTimeout(tools.createPowerShellTool(withFileTasksPath({})))
                  : terminalTools.bindDurable(
                      withDurableShellTimeout(tools.createPowerShellTool(withFileTasksPath({})))
                    )
              ]
            : []),
          ...(sandbox || resolveAgentCapabilities(agent).hostTools?.doctor ? [] : await terminalTools.durableTools())
        ]
      })
    )
    const codemode = createCodemodeExtension({ sandbox: new CodemodeSandbox(), models: false })
    // Scoped desktops share one DurableBackend registry that installs `cherry.codemode-tasks` once.
    if (namespace && codemode.tasks?.length) {
      const { tasks: _sharedTasks, ...scopedCodemode } = codemode
      registry.install(native.defineExtension(scopedCodemode))
    } else {
      registry.install(codemode)
    }
    const toolSearch = createToolSearchExtension()
    const toolSearchTools = (toolSearch.tools ?? []).map((tool) =>
      tool.name === 'tool_search'
        ? native.defineTool({
            ...tool,
            async execute(args, api, context) {
              const result = await tool.execute(args, api, context)
              if ('kind' in result) return result
              const pending = mcp.getPendingNamespaces()
              if (pending.length === 0) return result
              const note = `\n\nStill connecting (tools not yet indexed — retry shortly or call from codemode): ${pending
                .map((ns) => (ns.description ? `${ns.name} (${ns.description})` : ns.name))
                .join(', ')}`
              const baseOutput = result.output ?? []
              const output =
                baseOutput.length === 1 && baseOutput[0]?.type === 'text'
                  ? [{ ...baseOutput[0], text: `${baseOutput[0].text}${note}` }]
                  : [...baseOutput, { type: 'text' as const, text: note }]
              return { ...result, output }
            }
          })
        : tool
    )
    registry.install(native.defineExtension({ ...toolSearch, tools: toolSearchTools }))
    registry.install(mcp.extension)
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
          const hardBodyLimit = declaredUpstreamBodyLimit(childProvider)
          const bodyLimit = upstreamBodyLimit(childProvider)
          return {
            bodyLimit,
            ...(hardBodyLimit !== undefined ? { hardBodyLimit } : {}),
            budget: outboundMediaBudgetFor(bodyLimit, { id: piModel.id, name: piModel.name }),
            supportsImage: piModel.input.includes('image')
          }
        }
      })
    )
    // A replacement desktop still owes notifications for work retained by the previous connection.
    const claims = new Map<number, { active?: ShellClaimToken; idle?: ShellClaimToken; cleanupAbort: () => void }>()
    const settle = (taskId: number, accepted = false) => {
      const claim = claims.get(taskId)
      if (!claim) return
      claims.delete(taskId)
      claim.cleanupAbort()
      if (claim.active) {
        if (accepted) terminalTools.acknowledgeClaim(claim.active)
        else terminalTools.releaseActiveClaim(claim.active, { consumeBudget: true })
      }
      if (accepted && claim.idle) terminalTools.acknowledgeClaim(claim.idle)
    }
    registry.install(
      native.defineExtension({
        name: 'cherry.shell-completions',
        hooks: [
          native.hook(native.GenerationTask, {
            async beforeRequest(request, api, context) {
              settle(api.taskId)
              const live = await api.snapshot(native.LiveDoc, api.conversationId, context)
              const first = live?.run?.turns === 0 ? live.run.notification : undefined
              const marker = first === undefined ? undefined : await api.entry(first, context)
              const data = marker?.kind === 'cherry.shell-task-notification' ? marker.data : undefined
              const idle =
                data && typeof data === 'object' && !Array.isArray(data) && typeof data.submissionId === 'string'
                  ? terminalTools.findIdleClaimBySubmission(data.submissionId)
                  : undefined
              const active = terminalTools.claimActiveCompletions(String(api.conversationId))
              if (!idle && !active) return
              const onAbort = () => settle(api.taskId)
              context.abortSignal?.addEventListener('abort', onAbort, { once: true })
              claims.set(api.taskId, {
                active: active?.token,
                idle: idle?.token,
                cleanupAbort: () => context.abortSignal?.removeEventListener('abort', onAbort)
              })
              const items = [...(idle?.tasks ?? []), ...(active?.tasks ?? [])]
              return {
                messages: [
                  ...request.messages,
                  { role: 'system' as const, content: formatShellTaskCompletionNotice(items), timestamp: Date.now() }
                ]
              }
            },
            afterResponse(message, api) {
              settle(api.taskId, ['stop', 'length', 'toolUse'].includes(message.stopReason))
            }
          })
        ]
      })
    )
    registry.install(native.defineExtension({ name: desktopExtensionName, sections: prompt.sections }))
    registry.install(native.defineExtension({ name: childDesktopExtensionName, sections: prompt.childSections }))
    const taskResultExtensionName = 'cherry.task-result'
    if (snapshot.taskRunResult) {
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
    applyMcpExtension = (extension) => {
      const next = namespace
        ? native.defineExtension({ ...extension, name: `${namespace}/${extension.name}` })
        : extension
      registry.install(next)
    }
    desktopReady = true
    if (pendingMcpUpdate) {
      const next = pendingMcpUpdate
      pendingMcpUpdate = undefined
      applyMcpExtension(next)
    }
    const installed = registry.snapshot().installed()
    const rootDesktopName = namespace ? `${namespace}/${desktopExtensionName}` : desktopExtensionName
    const childDesktopName = namespace ? `${namespace}/${childDesktopExtensionName}` : childDesktopExtensionName
    const taskResultName = namespace ? `${namespace}/${taskResultExtensionName}` : taskResultExtensionName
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
      tools: { remove: disabledTools },
      cwd,
      instructions: prompt.instructions
    }
    // A child that inherits the parent's context answers its parent, not the task run.
    const inheritAgentConfig: AgentChange = {
      ...agentConfig,
      extensions: rootExtensions.filter((extension) => extension.name !== taskResultName)
    }
    const isGenUiTool = (name: string) => {
      const tool = mcp.metadata.get(name)
      return tool !== undefined && isGenUiToolName(tool.name, tool.serverId)
    }
    // An isolated child task's parent reads only its final text and never sees a drawn UI. A child that inherits
    // the parent's config keeps the tool, and Main denies its call instead.
    const childAgentConfig: AgentChange = {
      extensions: installed.filter(
        (extension) => extension.name !== rootDesktopName && extension.name !== taskResultName
      ),
      tools: {
        remove: installed
          .flatMap((extension) => extension.tools ?? [])
          .filter((tool) => isDisabled(tool.name) || isGenUiTool(tool.name))
      },
      cwd,
      instructions: null
    }
    // Tracks the latest external MCP catalog signature applied to `mcp` so revert toggles re-sync without rebuilding.
    let appliedCatalogSignature = snapshot.signature
    const getInteractionState = () =>
      application.get('AgentSessionRuntimeService').getInteractionState(input.sessionId, root?.contextId)
    return {
      snapshot,
      registry,
      agentConfig,
      inheritAgentConfig,
      childAgentConfig,
      mcp,
      environment,
      approval: {
        sessionId: input.sessionId,
        workspacePath: cwd,
        agentDataPath,
        getInteractionState,
        getPermissionMode: () => permissionMode,
        builtinRole: agent.configuration?.builtin_role,
        ...(fileTasksSkill
          ? {
              onFileTasksCall: (toolCallId: string, kind: FileTasksCall['kind']) =>
                noteFileTasksCall(input.sessionId, toolCallId, kind),
              onFileTasksAnswer: (call: Record<string, unknown>, isApproved: boolean) =>
                application.get('NewUserGuideService').reportCardAnswer(input.sessionId, call.command, isApproved),
              findContentQuestion: (call: ContentRuleCall) =>
                findContentQuestion(
                  { sessionId: input.sessionId, workspacePath: cwd, agentDataPath, skillPath: fileTasksSkill },
                  call
                ),
              fileTasks: {
                scriptPath: path.join(fileTasksSkill, 'scripts/file-tasks.mjs'),
                agentDataPath,
                searchPath: getPathFromEnvironment(fileTasksPath),
                shownPlan: async (isPlanCall) => {
                  // Nobody reads along in a scheduled run or an event turn, so no plan counts as shown there.
                  const { autoApproveHeadlessTools, readonlyEventTurn } = getInteractionState()
                  return autoApproveHeadlessTools || readonlyEventTurn
                    ? undefined
                    : findShownFileTasksPlan(input.sessionId, isPlanCall)
                }
              }
            }
          : {}),
        sandboxed: sandbox !== undefined,
        isDisabled,
        mcp: mcp.metadata,
        servers: snapshot.mcpServerSnapshots,
        mountedServers,
        additionalReadOnlyRoots: [...prompt.skillPaths, application.getPath('feature.agents.outputs')]
      },
      async reconcile(next: AgentRuntimeConnectInput, active: boolean) {
        if (!isUniqueModelId(next.modelId)) throw new Error('Provider model required')
        const current = await capturePiConnectionSnapshot(
          next.sessionId,
          next.agentId,
          next.modelId,
          next.knowledgeBaseIds
        )
        const sameStructure =
          current.structuralSignature !== undefined &&
          snapshot.structuralSignature !== undefined &&
          current.structuralSignature === snapshot.structuralSignature
        if (sameStructure && current.signature !== appliedCatalogSignature) {
          await mcp.syncExternalServers()
          appliedCatalogSignature = current.signature
        }
        activeProvider = current.provider
        activeModel = current.model
        mediaPolicy = resolvePiDurableMediaPolicy(activeProvider, activeModel)
        const names = resolvePiDisabledTools(disabledNames(current.agent), mcp.metadata)
        const mode = next.permissionModeOverride ?? current.agent.configuration?.permission_mode ?? 'default'
        // The approval gate reads the mode per tool call, so a change applies mid-turn from the next call.
        const permissionChanged = mode !== permissionMode
        permissionMode = mode
        disabled = active ? new Set([...disabled, ...names]) : names
        return {
          signature: sameStructure ? snapshot.signature : current.signature,
          permissionChanged
        }
      },
      async close() {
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
