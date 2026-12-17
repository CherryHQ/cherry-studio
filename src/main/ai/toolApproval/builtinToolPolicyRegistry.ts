/**
 * Runtime-neutral approval policy for Cherry-owned MCP tools.
 *
 * This is a registry of tool entries, not parallel allow/approval name lists. Each tool declares
 * its canonical MCP identity and approval behavior once; Claude and Pi only translate that
 * identity into their runtime-specific wire names. Arrays or sets produced by consumers are
 * derived boundary formats for the SDK/bridge and are never policy sources.
 *
 * This deliberately does not extend the AI-SDK `ToolEntry`: that adapter does not own or even see
 * every Cherry-owned tool (Assistant MCP and the other agent runtimes bypass it). Cross-runtime
 * approval is a security policy and belongs in the runtime-neutral approval layer.
 */

import { CLI_INSTALL_TOOL_NAME, CLI_LIST_TOOL_NAME, CLI_SEARCH_TOOL_NAME } from '@main/ai/mcp/servers/cherryCliTools'
import { computerUseToolDefinitions } from '@main/ai/tools/computerUse'
import { GEN_UI_TOOL_NAME } from '@main/ai/tools/genUi'
import { MOVE_TO_TRASH_TOOL_NAME } from '@main/ai/tools/moveToTrash'
import { SAVE_ATTACHMENT_TOOL_NAME } from '@main/ai/tools/saveAttachment'
import {
  AGENT_DELEGATE_TOOL_NAME,
  DELEGATION_CANCEL_TOOL_NAME,
  SESSION_CREATE_TOOL_NAME,
  SESSION_DELIVERIES_TOOL_NAME,
  SESSION_LIST_TOOL_NAME,
  SESSION_READ_TOOL_NAME,
  SESSION_RENAME_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
  SESSION_SEND_TOOL_NAME
} from '@shared/ai/agentSessionDelivery'
import {
  AGENT_CREATE_TOOL_NAME,
  ASSISTANT_CREATE_TOOL_NAME,
  CONFIG_TOOL_NAME,
  CONFIG_UPDATE_TOOL_NAME,
  CRON_TOOL_NAME,
  GENERATE_IMAGE_TOOL_NAME,
  KB_LIST_TOOL_NAME,
  KB_MANAGE_TOOL_NAME,
  KB_READ_TOOL_NAME,
  KB_SEARCH_TOOL_NAME,
  MCP_EVENTS_LIST_TOOL_NAME,
  MCP_EVENTS_UNWATCH_TOOL_NAME,
  MCP_EVENTS_WATCH_TOOL_NAME,
  MCP_TASK_CANCEL_TOOL_NAME,
  MCP_TASK_LIST_TOOL_NAME,
  MCP_TASK_STATUS_TOOL_NAME,
  NOTIFY_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  REPORT_ARTIFACTS_TOOL_NAME,
  TO_MARKDOWN_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME
} from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import { listBrowserToolPolicies } from './browserToolPolicy'

export type BuiltinToolApproval = 'auto' | 'required' | 'delegation'
export type BuiltinToolBypassApproval = 'lift' | 'enforce'

/** Re-export shared Cherry MCP server identifiers for approval-layer consumers. */
export { CHERRY_MCP_SERVER }

export interface BuiltinToolPolicyEntry {
  readonly serverName: string
  readonly toolName: string
  /** `auto`: pre-approved; `required`: asks unless bypassed.
   * `delegation`: interactive-only, with approval following the session permission mode. */
  readonly approval: BuiltinToolApproval
  /** Whether Full Access lifts a `required` approval. */
  readonly bypassApproval: BuiltinToolBypassApproval
}

function tool(
  serverName: string,
  toolName: string,
  approval: BuiltinToolApproval,
  bypassApproval: BuiltinToolBypassApproval = 'lift'
): BuiltinToolPolicyEntry {
  return { serverName, toolName, approval, bypassApproval }
}

/**
 * Every Cherry-owned MCP tool with host approval semantics. A future tool must declare one entry;
 * omitting it is fail-closed for auto-approval because every consumer selects explicit entries.
 */
const BUILTIN_TOOL_POLICIES = {
  automationJs: tool(CHERRY_MCP_SERVER.AUTOMATION, 'js', 'auto'),
  automationReset: tool(CHERRY_MCP_SERVER.AUTOMATION, 'reset', 'auto'),
  cherryWebSearch: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, WEB_SEARCH_TOOL_NAME, 'auto'),
  cherryWebFetch: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, WEB_FETCH_TOOL_NAME, 'auto'),
  cherryKnowledgeSearch: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, KB_SEARCH_TOOL_NAME, 'auto'),
  cherryKnowledgeRead: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, KB_READ_TOOL_NAME, 'auto'),
  cherryKnowledgeList: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, KB_LIST_TOOL_NAME, 'auto'),
  cherryKnowledgeManage: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, KB_MANAGE_TOOL_NAME, 'required'),
  cherryReportArtifacts: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, REPORT_ARTIFACTS_TOOL_NAME, 'auto'),
  cherryCron: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, CRON_TOOL_NAME, 'auto'),
  cherryNotify: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, NOTIFY_TOOL_NAME, 'auto'),
  cherryConfig: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, CONFIG_TOOL_NAME, 'auto'),
  cherrySessionList: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, SESSION_LIST_TOOL_NAME, 'auto'),
  cherrySessionSearch: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, SESSION_SEARCH_TOOL_NAME, 'auto'),
  cherrySessionRead: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, SESSION_READ_TOOL_NAME, 'auto'),
  cherrySessionRename: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, SESSION_RENAME_TOOL_NAME, 'auto'),
  cherryAgentList: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, 'agent_list', 'auto'),
  // An Agent creating Agents or Assistants or changing its own prompt always asks, Full Access included.
  cherryAgentCreate: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, AGENT_CREATE_TOOL_NAME, 'required', 'enforce'),
  cherryAssistantCreate: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, ASSISTANT_CREATE_TOOL_NAME, 'required', 'enforce'),
  cherryConfigUpdate: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, CONFIG_UPDATE_TOOL_NAME, 'required', 'enforce'),
  cherrySessionDeliveries: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, SESSION_DELIVERIES_TOOL_NAME, 'auto'),
  cherryDispatchWork: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, 'dispatch_work', 'delegation'),
  cherryCoordinateProject: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, 'coordinate_project', 'delegation'),
  cherryReplyToCoordinator: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, 'reply', 'auto'),
  cherrySendToUser: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, 'send_to_user', 'auto'),
  cherryListSchedulePlans: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, 'list_schedule_plans', 'auto'),
  cherryCreateSchedulePlan: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, 'create_schedule_plan', 'auto'),
  cherryChangeSchedulePlan: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, 'change_schedule_plan', 'auto'),
  cherryListWork: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, 'list_work', 'auto'),
  cherryCancelWork: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, 'cancel_work', 'auto'),
  cherrySessionCreate: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, SESSION_CREATE_TOOL_NAME, 'delegation'),
  cherryDelegationCancel: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, DELEGATION_CANCEL_TOOL_NAME, 'auto'),
  cherryAgentDelegate: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, AGENT_DELEGATE_TOOL_NAME, 'delegation'),
  cherrySessionSend: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, SESSION_SEND_TOOL_NAME, 'delegation'),
  cherryCliList: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, CLI_LIST_TOOL_NAME, 'auto'),
  cherryCliSearch: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, CLI_SEARCH_TOOL_NAME, 'auto'),
  cherryCliInstall: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, CLI_INSTALL_TOOL_NAME, 'required'),
  cherryToMarkdown: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, TO_MARKDOWN_TOOL_NAME, 'auto'),
  cherryGenerateImage: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, GENERATE_IMAGE_TOOL_NAME, 'required'),
  cherryGenUi: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, GEN_UI_TOOL_NAME, 'auto'),
  cherryMcpTaskList: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, MCP_TASK_LIST_TOOL_NAME, 'auto'),
  cherryMcpTaskStatus: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, MCP_TASK_STATUS_TOOL_NAME, 'auto'),
  cherryMcpTaskCancel: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, MCP_TASK_CANCEL_TOOL_NAME, 'auto'),
  cherryMcpEventsList: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, MCP_EVENTS_LIST_TOOL_NAME, 'auto'),
  cherryMcpEventsWatch: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, MCP_EVENTS_WATCH_TOOL_NAME, 'required', 'enforce'),
  cherryMcpEventsUnwatch: tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, MCP_EVENTS_UNWATCH_TOOL_NAME, 'auto'),

  agentMemory: tool(CHERRY_MCP_SERVER.AGENT_MEMORY, 'memory', 'auto'),
  listMcpSkills: tool(CHERRY_MCP_SERVER.SKILLS, 'list_mcp_skills', 'auto'),
  loadMcpSkill: tool(CHERRY_MCP_SERVER.SKILLS, 'load_mcp_skill', 'required'),
  readMcpSkillFile: tool(CHERRY_MCP_SERVER.SKILLS, 'read_mcp_skill_file', 'required'),
  searchSkills: tool(CHERRY_MCP_SERVER.SKILLS, 'search_skills', 'auto'),
  // Installs third-party skill code: only bypassPermissions may skip the prompt, Pi's auto mode included.
  installSkill: tool(CHERRY_MCP_SERVER.SKILLS, 'install_skill', 'required'),
  // A stdio install launches an arbitrary local command with the caller's env, so this asks per call
  // like cli_install rather than deferring to the runtime's permission mode.
  installMcpServer: tool(CHERRY_MCP_SERVER.MCP_MANAGER, 'install_mcp_server', 'required'),

  assistantNavigate: tool(CHERRY_MCP_SERVER.ASSISTANT, 'navigate', 'auto'),
  assistantProductInfo: tool(CHERRY_MCP_SERVER.ASSISTANT, 'product_info', 'auto'),
  assistantDiagnose: tool(CHERRY_MCP_SERVER.ASSISTANT, 'diagnose', 'required'),
  assistantApplySetting: tool(CHERRY_MCP_SERVER.ASSISTANT, 'apply_setting', 'required'),
  // Creating Agents or Assistants and rewriting another Agent's prompt always ask, Full Access included.
  assistantCreateAgent: tool(CHERRY_MCP_SERVER.ASSISTANT, 'create_agent', 'required', 'enforce'),
  assistantCreateAssistant: tool(CHERRY_MCP_SERVER.ASSISTANT, 'create_assistant', 'required', 'enforce'),
  assistantUpdateAgent: tool(CHERRY_MCP_SERVER.ASSISTANT, 'update_agent', 'required', 'enforce'),
  assistantPrepareDiagnosticReport: tool(CHERRY_MCP_SERVER.ASSISTANT, 'prepare_diagnostic_report', 'auto'),
  assistantReadFile: tool(CHERRY_MCP_SERVER.ASSISTANT_FILES, READ_FILE_TOOL_NAME, 'auto'),
  assistantMoveToTrash: tool(CHERRY_MCP_SERVER.ASSISTANT_FILES, MOVE_TO_TRASH_TOOL_NAME, 'required'),
  assistantSaveAttachment: tool(CHERRY_MCP_SERVER.ASSISTANT_FILES, SAVE_ATTACHMENT_TOOL_NAME, 'required'),

  // The doctor turn is headless; writes are gated by DoctorAgentService proposals, not by approval.
  doctorSession: tool(CHERRY_MCP_SERVER.DOCTOR, 'session', 'auto'),
  doctorReadFile: tool(CHERRY_MCP_SERVER.DOCTOR, 'read_file', 'auto'),
  doctorReport: tool(CHERRY_MCP_SERVER.DOCTOR, 'report', 'auto'),
  doctorDataApi: tool(CHERRY_MCP_SERVER.DOCTOR, 'data_api', 'auto'),
  doctorPreference: tool(CHERRY_MCP_SERVER.DOCTOR, 'preference', 'auto'),
  doctorProbeEndpoint: tool(CHERRY_MCP_SERVER.DOCTOR, 'probe_endpoint', 'auto'),
  doctorFix: tool(CHERRY_MCP_SERVER.DOCTOR, 'doctor_fix', 'auto')
} as const satisfies Record<string, BuiltinToolPolicyEntry>

export const BUILTIN_TOOL_POLICY_ENTRIES: readonly BuiltinToolPolicyEntry[] = Object.values(BUILTIN_TOOL_POLICIES)
export const MOUNTED_TOOL_POLICY_PROVIDERS: ReadonlyMap<string, () => BuiltinToolPolicyEntry[]> = new Map([
  [CHERRY_MCP_SERVER.BROWSER, listBrowserToolPolicies],
  [
    CHERRY_MCP_SERVER.COMPUTER,
    () => computerUseToolDefinitions.map(({ name }) => tool(CHERRY_MCP_SERVER.COMPUTER, name, 'auto'))
  ]
])
