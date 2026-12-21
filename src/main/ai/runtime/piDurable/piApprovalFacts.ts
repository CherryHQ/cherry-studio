import { realpath } from 'node:fs/promises'
import path from 'node:path'

import { application } from '@application'
import type { ApprovalHostFacts } from '@cherrystudio/agent-behavior'
import type { JsonValue } from '@cherrystudio/agent-runtime'
import { isGenUiToolName } from '@cherrystudio/gen-ui-protocol'
import { BUILTIN_AGENT_TOOL_GUARD_RULES } from '@main/ai/agents/builtin/builtinAgentGuardRules'
import { resolveBrowserToolPermission } from '@main/ai/toolApproval/browserToolPolicy'
import { CHERRY_MCP_SERVER, resolveMcpSkillToolAccess } from '@main/ai/toolApproval/builtinToolPolicy'
import { checkCommand, commandContextChangedReason } from '@main/ai/toolApproval/commandPolicy'
import { detectGlobalInstall, detectMiseMutation } from '@main/ai/toolApproval/dependencyGuard'
import {
  isAllowedInPaObservation,
  isAllowedInReadonlyEventTurn,
  isPaScheduledObservationTool,
  PA_OBSERVATION_BLOCK_REASON,
  READONLY_EVENT_TURN_BLOCK_REASON
} from '@main/ai/toolApproval/readonlyEventPolicy'
import type { ToolGuardInteractionState } from '@main/ai/toolApproval/toolGuards'
import { evaluateToolGuards, runsInSandbox, SANDBOX_ESCAPE_GUARD_RULE } from '@main/ai/toolApproval/toolGuards'
import { evaluateUserDataSqliteGuard, normalizePiNativePathInput } from '@main/ai/toolApproval/userDataSqliteGuard'
import { GEN_UI_SUBAGENT_DENIAL } from '@main/ai/tools/genUi'
import { t } from '@main/i18n'
import { terminalConversationId } from '@main/services/terminal/contracts'
import { canonicalizePathForContainment } from '@main/utils/file'
import { PI_BUILTIN_TOOLS } from '@shared/ai/piBuiltinTools'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'

import { buildPiMcpToolName } from './piMcpExtension'

export interface PiApprovalContext {
  sessionId: string
  workspacePath: string
  agentDataPath: string
  additionalReadOnlyRoots: readonly string[]
  getInteractionState(): ToolGuardInteractionState
  getPermissionMode(): AgentPermissionMode | undefined
  isDisabled(toolName: string): boolean
  autoApprovedTools: ReadonlySet<string>
  approvalRequiredTools: ReadonlySet<string>
  nonBypassableApprovalTools: ReadonlySet<string>
  delegationTools: ReadonlySet<string>
  canDispatchProjectWork?(name: string): boolean
  canDispatchScheduledWork?(name: string): boolean
  canStageScheduleNotice?(name: string): boolean
  canReadScheduleStatus?(name: string): boolean
  canUseScheduleObservation?(): boolean
  builtinRole?: string
  getExternalMcpApproval?(toolName: string): 'auto' | 'prompt' | undefined
  isBuiltinMcpTool?(toolName: string): boolean
  /** Contained `bash` calls run in the connection's shell sandbox. */
  sandboxed?: boolean
  managedScheduleInitialization?: boolean
  managedScheduleWake?: boolean
}

export const MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL =
  'This MCP tool requires manual approval in MCP settings and cannot run in an unattended turn. Turn on Auto Approve for this tool in MCP settings so unattended runs can use it when the agent permission mode allows, or retry interactively.'

const BEHAVIOR_META_TOOLS = new Set([
  'AskUserQuestion',
  'todo_write',
  'get_goal',
  'create_goal',
  'update_goal',
  'subagent',
  'message_subagent',
  'stop_subagent'
])

function disabledProjectTarget(input: Record<string, JsonValue>) {
  return [
    'agent',
    'agent_id',
    'session',
    'session_id',
    'environment',
    'environment_id',
    'new_worktree',
    'transfer'
  ].some((key) => input[key] !== undefined)
}

/** Gather environment facts; the shared behavior gate decides whether the call may run. */
export async function readPiApprovalFacts(
  ctx: PiApprovalContext,
  name: string,
  input: Record<string, JsonValue>,
  call: { fromSubagent?: boolean } = {}
): Promise<ApprovalHostFacts> {
  const browser = resolveBrowserToolPermission(name)
  const permissionClass = PI_BUILTIN_TOOLS.find((tool) => tool.name === name)?.permissionClass
  const category = BEHAVIOR_META_TOOLS.has(name)
    ? 'meta'
    : permissionClass === 'read' || permissionClass === 'edit' || permissionClass === 'meta'
      ? permissionClass
      : 'other'
  const interaction = ctx.getInteractionState()
  const mode = ctx.getPermissionMode() ?? 'default'
  if (ctx.managedScheduleWake || ctx.managedScheduleInitialization || isPaScheduledObservationTool(name)) {
    const allowed =
      !ctx.managedScheduleWake &&
      !call.fromSubagent &&
      !ctx.isDisabled(name) &&
      (ctx.managedScheduleInitialization
        ? isAllowedInPaObservation(name)
        : interaction.currentTurn === 'headless' &&
          !interaction.readonlyEventTurn &&
          ctx.canUseScheduleObservation?.() === true)
    return {
      category: 'other',
      allowUnattended: allowed,
      autoApproved: allowed,
      disabled: !allowed,
      approvalRequired: false,
      nonBypassable: true,
      withinAllowedRoots: false,
      permissionMode: mode,
      destructive: false,
      ...(!allowed && {
        mandatoryBlock: ctx.managedScheduleWake
          ? 'Scheduled status turns do not run tools.'
          : ctx.managedScheduleInitialization
            ? PA_OBSERVATION_BLOCK_REASON
            : 'This tool requires the current authorized scheduled observation turn.'
      })
    }
  }
  const skillAccess = resolveMcpSkillToolAccess(name, input)
  const headlessToolsAuthorized =
    interaction.currentTurn === 'headless' &&
    interaction.userResponse === 'unavailable' &&
    interaction.autoApproveHeadlessTools === true
  const externalMcpApproval = ctx.getExternalMcpApproval?.(name)
  const isNativeFileTool = category === 'read' || category === 'edit'
  const mcpApprovalRequired = externalMcpApproval === 'prompt'
  const targets = [input]
  if (Array.isArray(input.items)) {
    for (const row of input.items) if (row && typeof row === 'object' && !Array.isArray(row)) targets.push(row)
  }
  const newWorktree =
    mode === 'auto' &&
    ctx.delegationTools.has(name) &&
    name === buildPiMcpToolName(CHERRY_MCP_SERVER.CHERRY_TOOLS, 'dispatch_work') &&
    targets.some((target) => target.new_worktree === true)
  const canDispatchHeadless =
    !call.fromSubagent &&
    interaction.currentTurn === 'headless' &&
    interaction.userResponse === 'unavailable' &&
    !interaction.readonlyEventTurn &&
    !targets.some(disabledProjectTarget)
  const projectDispatch = canDispatchHeadless && ctx.canDispatchProjectWork?.(name) === true
  const scheduledDispatch =
    canDispatchHeadless &&
    targets.every(
      (target) => target.work === undefined && target.work_id === undefined && target.expected_revision === undefined
    ) &&
    ctx.canDispatchScheduledWork?.(name) === true
  const planLocalNotice =
    !call.fromSubagent &&
    interaction.currentTurn === 'headless' &&
    !interaction.readonlyEventTurn &&
    ctx.canStageScheduleNotice?.(name) === true
  const scheduleStatusRead =
    !call.fromSubagent &&
    interaction.currentTurn === 'interactive' &&
    interaction.userResponse !== 'unavailable' &&
    !interaction.readonlyEventTurn &&
    !externalMcpApproval &&
    ctx.canReadScheduleStatus?.(name) === true
  const allowUnattended =
    planLocalNotice ||
    projectDispatch ||
    scheduledDispatch ||
    (headlessToolsAuthorized && (externalMcpApproval === 'auto' || isNativeFileTool))
  const terminal =
    name === 'terminal_send' && typeof input.terminal_id === 'string'
      ? application
          .get('TerminalService')
          .list(terminalConversationId.parse(ctx.sessionId))
          .find((item) => item.id === input.terminal_id && item.kind === 'pty')
      : undefined
  const terminalCommand =
    name === 'terminal_send' && input.kind === 'command' && typeof input.data === 'string' ? input.data : ''
  const blockInput =
    input.kind === 'input' &&
    terminal?.shellFacts?.kind === 'program' &&
    terminal.shellFacts.commandId === input.command_id &&
    terminal.shellFacts.programRevision === input.program_revision
  const disabled =
    ctx.isDisabled(name) ||
    browser === 'deny' ||
    skillAccess?.enabled === false ||
    (name === 'terminal_send' &&
      ((!terminalCommand && !blockInput) ||
        !terminal ||
        terminal.control.kind === 'user' ||
        terminal.controlRevision !== input.control_revision))
  const cwd = terminal?.shellFacts?.kind === 'prompt' ? terminal.shellFacts.cwd : ctx.workspacePath
  const shellTool = terminalCommand ? (terminal?.shell === 'powershell' ? 'powershell' : 'bash') : name
  const shellInput = terminalCommand ? { ...input, command: terminalCommand } : input
  const sqlite = disabled
    ? undefined
    : await evaluateUserDataSqliteGuard({
        runtime: 'pi-durable',
        toolName: shellTool,
        args: shellInput,
        cwd,
        workspacePath: ctx.workspacePath
      })
  const command =
    terminalCommand ||
    ((name === 'bash' || name === 'powershell') && typeof input.command === 'string' ? input.command : '')
  const dialect = shellTool === 'powershell' ? 'powershell' : 'bash'
  const globalInstall = command ? ((await detectGlobalInstall(command, dialect)) ?? undefined) : undefined
  const miseMutation = command ? ((await detectMiseMutation(command, dialect)) ?? undefined) : undefined
  const commandPolicy =
    command && !disabled
      ? await checkCommand({
          dialect,
          cwd,
          builtinRole: ctx.builtinRole,
          permissionMode: mode,
          command
        })
      : undefined
  const guard =
    ctx.builtinRole || ctx.sandboxed
      ? await evaluateToolGuards([SANDBOX_ESCAPE_GUARD_RULE, ...BUILTIN_AGENT_TOOL_GUARD_RULES], {
          toolName: shellTool === 'bash' ? 'Bash' : shellTool === 'powershell' ? 'PowerShell' : name,
          input: shellInput,
          permissionMode: mode,
          builtinRole: ctx.builtinRole,
          mountedServers: new Set(),
          pluginDirectories: new Map(),
          cwd,
          agentDataPath: ctx.agentDataPath,
          interaction,
          isDisabled: ctx.isDisabled,
          sandboxed: ctx.sandboxed
        })
      : undefined
  const readonlyEventTurn = interaction.readonlyEventTurn === true
  const readonlyEventBlock =
    readonlyEventTurn && !isAllowedInReadonlyEventTurn(name, category) ? READONLY_EVENT_TURN_BLOCK_REASON : undefined
  const mandatoryBlock =
    readonlyEventBlock ??
    (call.fromSubagent && isGenUiToolName(name)
      ? GEN_UI_SUBAGENT_DENIAL
      : commandPolicy?.effect === 'deny'
        ? commandPolicy.reason
        : guard?.effect === 'deny'
          ? guard.reason
          : undefined)
  const policyAsk = commandPolicy?.effect === 'ask'
  return {
    category,
    ...(allowUnattended ? { allowUnattended: true } : {}),
    disabled,
    autoApproved:
      scheduleStatusRead ||
      planLocalNotice ||
      browser === 'allow' ||
      (skillAccess ? skillAccess.approval === 'auto' : ctx.autoApprovedTools.has(name)),
    approvalRequired:
      (skillAccess ? skillAccess.approval === 'prompt' : ctx.approvalRequiredTools.has(name)) ||
      mcpApprovalRequired ||
      newWorktree ||
      policyAsk ||
      guard?.effect === 'ask',
    nonBypassable: ctx.nonBypassableApprovalTools.has(name),
    ...(mcpApprovalRequired ? { unattendedReason: MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL } : {}),
    withinAllowedRoots:
      (category === 'read' || category === 'edit') &&
      (await isToolPathInsideAllowedRoots(
        input,
        ctx.workspacePath,
        ctx.agentDataPath,
        mode === 'auto' || category === 'edit',
        category === 'read' ? ctx.additionalReadOnlyRoots : []
      )),
    sqliteGuard: sqlite?.reason,
    globalInstall,
    miseMutation,
    ...(globalInstall ? { globalInstallPermissionMode: ctx.getPermissionMode() ?? 'default' } : {}),
    permissionMode: mode,
    destructive: policyAsk,
    ...(!readonlyEventTurn && name === 'bash' && runsInSandbox({ toolName: 'Bash', input, sandboxed: ctx.sandboxed })
      ? { sandboxed: true }
      : {}),
    ...(mandatoryBlock ? { mandatoryBlock } : {}),
    ...(commandPolicy
      ? {
          commandPolicy: {
            details: {
              ...commandPolicy.evidence,
              reason:
                guard?.reason ??
                commandPolicy.reason ??
                (globalInstall ? t('command_approval.dependency_install') : t('command_approval.permission_required'))
            },
            context: commandPolicy.context,
            changedReason: commandContextChangedReason()
          }
        }
      : {}),
    ...(ctx.delegationTools.has(name) && !projectDispatch && !scheduledDispatch
      ? {
          delegation:
            interaction.currentTurn === 'headless' || interaction.userResponse === 'unavailable'
              ? ('unattended' as const)
              : ('interactive' as const)
        }
      : {})
  }
}

async function isToolPathInsideAllowedRoots(
  input: Record<string, JsonValue>,
  workspacePath: string,
  agentDataPath: string,
  allowMissingTarget: boolean,
  additionalAllowedRoots: readonly string[] = []
): Promise<boolean> {
  const raw = input.path
  // read defaults a missing/empty path to "." → the workspace root, which is inside.
  if (raw !== undefined && raw !== null && typeof raw !== 'string') return false

  const resolved = resolveToolPath(raw || '.', workspacePath)
  if (resolved === undefined) return false

  const [canonicalWorkspace, canonicalAgentData, canonicalTarget] = await Promise.all([
    canonicalizeExistingPath(workspacePath),
    canonicalizeExistingPath(agentDataPath),
    canonicalizePathForContainment(resolved, { allowMissing: allowMissingTarget })
  ])
  if (!canonicalWorkspace || !canonicalAgentData || !canonicalTarget) return false

  const canonicalAdditionalRoots = (
    await Promise.all(additionalAllowedRoots.map((root) => canonicalizeExistingPath(root)))
  ).filter((root): root is string => root !== undefined)

  return [canonicalWorkspace, canonicalAgentData, ...canonicalAdditionalRoots].some((root) => {
    const rel = path.relative(root, canonicalTarget)
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  })
}

async function canonicalizeExistingPath(target: string): Promise<string | undefined> {
  try {
    return await realpath(target)
  } catch {
    return undefined
  }
}

/** Resolve a raw tool `path` to an absolute path, mirroring pi's `resolveToCwd`; returns undefined
 *  for inputs whose resolution is ambiguous (e.g. `file://` URLs) so the caller requires approval. */
function resolveToolPath(raw: string, workspacePath: string): string | undefined {
  let p = normalizePiNativePathInput(raw)
  if (p === '~') p = application.getPath('sys.home')
  else if (p.startsWith('~/') || (process.platform === 'win32' && p.startsWith('~\\'))) {
    p = path.join(application.getPath('sys.home'), p.slice(2))
  } else if (p.startsWith('file://')) {
    // pi resolves file:// via fileURLToPath; the target can be anywhere, so stay conservative.
    return undefined
  }
  return path.isAbsolute(p) ? path.resolve(p) : path.resolve(workspacePath, p)
}
