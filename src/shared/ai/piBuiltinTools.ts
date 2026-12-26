export type PiBuiltinToolCategory = 'file' | 'shell' | 'search'
export type PiToolPermissionClass = 'read' | 'edit' | 'shell' | 'meta'

export type PiBuiltinToolDescriptor = {
  /** pi's runtime-native lowercase tool name == disabledTools write-back id. Never rename these to
   *  Claude casing — that would corrupt pi's tool identity and the approval/policy lookups (D8). */
  name: string
  category: PiBuiltinToolCategory
  /** Catalog default: read-only tools are auto-approved, mutating/side-effecting tools prompt.
   *  The authoritative per-turn gate is the pi approval extension. */
  approval: 'auto' | 'prompt'
  permissionClass: PiToolPermissionClass
  platform?: 'win32'
}

export const PI_TOOL_SEARCH_TOOL_NAME = 'tool_search'
export const PI_TOOL_CALL_TOOL_NAME = 'tool_call'
export const PI_TOOL_EXEC_TOOL_NAME = 'codemode'
export const PI_TOOL_RECALL_TOOL_NAME = 'vcc_recall'

export const PI_NATIVE_BUILTIN_TOOLS = [
  { name: 'read', category: 'file', approval: 'auto', permissionClass: 'read' },
  { name: 'grep', category: 'search', approval: 'auto', permissionClass: 'read' },
  { name: 'find', category: 'search', approval: 'auto', permissionClass: 'read' },
  { name: 'ls', category: 'search', approval: 'auto', permissionClass: 'read' },
  { name: 'bash', category: 'shell', approval: 'prompt', permissionClass: 'shell' },
  { name: 'powershell', category: 'shell', approval: 'prompt', permissionClass: 'shell', platform: 'win32' },
  { name: 'terminal_open', category: 'shell', approval: 'prompt', permissionClass: 'shell' },
  { name: 'terminal_send', category: 'shell', approval: 'prompt', permissionClass: 'shell' },
  { name: 'terminal_list', category: 'shell', approval: 'auto', permissionClass: 'meta' },
  { name: 'terminal_signal', category: 'shell', approval: 'prompt', permissionClass: 'shell' },
  { name: 'terminal_read', category: 'shell', approval: 'auto', permissionClass: 'meta' },
  { name: 'terminal_close', category: 'shell', approval: 'prompt', permissionClass: 'shell' },
  { name: 'shell_task_list', category: 'shell', approval: 'auto', permissionClass: 'meta' },
  { name: 'shell_task_read', category: 'shell', approval: 'auto', permissionClass: 'meta' },
  { name: 'shell_task_stop', category: 'shell', approval: 'prompt', permissionClass: 'shell' },
  { name: 'edit', category: 'file', approval: 'prompt', permissionClass: 'edit' },
  { name: 'write', category: 'file', approval: 'prompt', permissionClass: 'edit' }
] as const satisfies readonly PiBuiltinToolDescriptor[]

// Single catalog shared by runtime policy and the edit dialog for Pi native tools.
export const PI_BUILTIN_TOOLS = [
  ...PI_NATIVE_BUILTIN_TOOLS,
  { name: PI_TOOL_RECALL_TOOL_NAME, category: 'search', approval: 'auto', permissionClass: 'meta' },
  { name: PI_TOOL_SEARCH_TOOL_NAME, category: 'search', approval: 'auto', permissionClass: 'meta' },
  { name: PI_TOOL_EXEC_TOOL_NAME, category: 'shell', approval: 'auto', permissionClass: 'meta' }
] as const satisfies readonly PiBuiltinToolDescriptor[]

/** Keep runtime policy and the edit form aligned with previously stored tool names. */
export function normalizePiDisabledToolId(name: string): string {
  if (name === 'tool_exec') return PI_TOOL_EXEC_TOOL_NAME
  return PI_NATIVE_BUILTIN_TOOLS.find((tool) => tool.name === name.toLowerCase())?.name ?? name
}
