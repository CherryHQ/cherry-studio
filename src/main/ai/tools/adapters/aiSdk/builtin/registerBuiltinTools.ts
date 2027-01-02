import { registry, type ToolRegistry } from '../registry'
import { createBuiltinPluginTools } from './builtinPluginTools'
import { createFsReadToolEntry } from './FsReadTool'
import { createMcpResourceListToolEntry } from './McpResourceListTool'
import { createMcpResourceReadToolEntry } from './McpResourceReadTool'
import { createReadFileToolEntry } from './ReadFileTool'

export function registerBuiltinTools(reg: ToolRegistry = registry): void {
  for (const entry of createBuiltinPluginTools()) reg.register(entry)

  // Request-scoped paging, attachment reads and MCP resource access remain host capabilities.
  reg.register(createFsReadToolEntry())
  reg.register(createMcpResourceListToolEntry())
  reg.register(createMcpResourceReadToolEntry())
  reg.register(createReadFileToolEntry())
}
