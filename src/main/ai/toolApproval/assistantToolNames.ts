/**
 * Tool names exposed by the in-process `assistant` MCP server.
 *
 * Declared in the approval layer — which already owns every Cherry tool's canonical identity — so
 * the server, the policy registry and the built-in Agents' capability table name the same tools
 * without importing each other. Deliberately import-free: `mcp/servers/assistant.ts` depends on
 * this, so anything it pulled in would close a cycle back through the MCP layer.
 */

/**
 * Re-export Assistant MCP tool names from `@shared/ai/tools/cherryToolIdentity` so
 * main-process approval, MCP servers, and renderer helpers share a single source of truth.
 */
export { type AssistantToolName, DEFAULT_ASSISTANT_TOOL_NAMES } from '@shared/ai/tools/cherryToolIdentity'
