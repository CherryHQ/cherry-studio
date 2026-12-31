/**
 * Tool names exposed by the host-gated domain MCP servers (`app`, `workspace`, `files`).
 *
 * Declared in the approval layer — which already owns every Cherry tool's canonical identity — so
 * the servers, the policy registry, data services, and built-in Agent capabilities name the same
 * tools without importing each other. Deliberately import-free to avoid cycles.
 */

export const APP_HOST_TOOL_NAMES = [
  'navigate',
  'diagnose',
  'product_info',
  'apply_setting',
  'prepare_diagnostic_report'
] as const

export type AppHostToolName = (typeof APP_HOST_TOOL_NAMES)[number]

export const REDACTION_TOOL_NAMES = ['redaction_status', 'redaction_overview', 'redaction_update'] as const
export type RedactionToolName = (typeof REDACTION_TOOL_NAMES)[number]

export const DOCTOR_TOOL_NAMES = [
  'session',
  'read_file',
  'report',
  'data_api',
  'preference',
  'probe_endpoint',
  'doctor_fix'
] as const

export type DoctorToolName = (typeof DOCTOR_TOOL_NAMES)[number]

export const WORKSPACE_HOST_TOOL_NAMES = ['create_agent', 'create_assistant', 'update_agent'] as const

export type WorkspaceHostToolName = (typeof WORKSPACE_HOST_TOOL_NAMES)[number]

export const HOST_FILE_TOOL_NAMES = ['read_file', 'save_attachment', 'move_to_trash'] as const

export type HostFileToolName = (typeof HOST_FILE_TOOL_NAMES)[number]

export const DEFAULT_ASSISTANT_TOOL_NAMES = [...APP_HOST_TOOL_NAMES, ...WORKSPACE_HOST_TOOL_NAMES] as const

export type AssistantToolName = (typeof DEFAULT_ASSISTANT_TOOL_NAMES)[number]
