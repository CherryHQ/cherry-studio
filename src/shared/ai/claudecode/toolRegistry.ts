/**
 * Single declarative source of truth for Claude Code agent tools.
 *
 * Each tool declares its own metadata, its dependencies, and (optionally) a predicate for when it
 * is enabled. The allowed/disallowed set for a session is *derived* from those declarations plus a
 * runtime context — there are no side tables of tool-name relationships. This drives backend policy
 * (which tools are blocked / the canUseTool catalog) and the edit-dialog catalog UI.
 *
 * Migration in progress: this is intended to replace the hand-maintained lists in `builtinTools.ts`
 * and the renderer's tool metadata, which still coexist until those call sites are ported.
 */

import { type CherryMcpServerId } from '@shared/ai/tools/cherryToolIdentity'
import { parseFunctionCallToolName } from '@shared/ai/tools/mcpToolName'

import type { ClaudeToolDescriptor } from './toolRules'

export type ClaudeToolCategory = 'shell' | 'file' | 'search' | 'orchestration' | 'media' | 'context'

/**
 * Tool visibility / availability policy:
 * - `user`     shown in the edit dialog, user toggles enable/disable
 * - `internal` always enabled, hidden from the UI
 * - `disabled` always blocked (added to the SDK `disallowedTools` hard-block list)
 *
 * Orthogonal to exposure, a tool may declare `dependsOn` (other tools it requires) here, and a
 * runtime enable-predicate in main (`src/main/ai/tools/adapters/claudeCode/toolConditions.ts`).
 * Both can additionally disable it — see `resolveDisallowedTools` there.
 */
export type ClaudeToolExposure = 'user' | 'internal' | 'disabled'

export interface ClaudeToolDescriptorDef {
  /** Runtime-native tool name == write-back id. SDK bare name (e.g. `Bash`) or `mcp__server__wire`. */
  name: string
  category: ClaudeToolCategory
  exposure: ClaudeToolExposure
  /** English copy shown in the catalog today; migrates to an i18n key in a later PR. */
  description: string
  /** Other tools this one requires — if any is disabled, this tool is disabled too (transitively). */
  dependsOn?: readonly string[]
  /** Set for in-process MCP tools — the server hosting this tool (drives injection). */
  mcpServer?: CherryMcpServerId
  /** Tool is unavailable unless the agent has at least one bound knowledge base. */
  requiresKnowledgeScope?: true
  /** The tool cannot complete meaningfully without a live user's response. */
  requiresUserInteraction?: true
}

/**
 * The registry. Keys are stable friendly identifiers; `name` is the runtime tool name.
 * For SDK tools key === name; for MCP tools key is friendly (e.g. `CherryWebSearch`).
 */
const CLAUDE_TOOL_REGISTRY = {
  // ── shell ────────────────────────────────────────────────────────
  Bash: {
    name: 'Bash',
    category: 'shell',
    exposure: 'user',
    description: 'Executes shell commands in your environment'
  },
  // Legacy runtime tool name (the SDK union types background output as TaskOutput); render-only.
  // Useless without Bash, so it follows Bash's enable state.
  BashOutput: {
    name: 'BashOutput',
    category: 'shell',
    exposure: 'internal',
    description: 'Retrieves output from a running background shell',
    dependsOn: ['Bash']
  },
  REPL: {
    name: 'REPL',
    category: 'shell',
    exposure: 'disabled',
    description: 'Runs code in a persistent REPL session'
  },

  // ── file ─────────────────────────────────────────────────────────
  Read: { name: 'Read', category: 'file', exposure: 'user', description: 'Reads the contents of files' },
  Edit: { name: 'Edit', category: 'file', exposure: 'user', description: 'Makes targeted edits to specific files' },
  Write: { name: 'Write', category: 'file', exposure: 'user', description: 'Creates or overwrites files' },
  NotebookEdit: {
    name: 'NotebookEdit',
    category: 'file',
    exposure: 'disabled',
    description: 'Modifies Jupyter notebook cells'
  },

  // ── search (local) ───────────────────────────────────────────────
  Glob: { name: 'Glob', category: 'search', exposure: 'user', description: 'Finds files based on pattern matching' },
  Grep: { name: 'Grep', category: 'search', exposure: 'user', description: 'Searches for patterns in file contents' },

  // ── orchestration ────────────────────────────────────────────────
  Agent: {
    name: 'Agent',
    category: 'orchestration',
    exposure: 'internal',
    description: 'Runs a sub-agent to handle complex, multi-step tasks'
  },
  // Legacy render-only alias of Agent; not a member of the SDK tool union.
  Task: {
    name: 'Task',
    category: 'orchestration',
    exposure: 'internal',
    description: 'Runs a sub-agent to handle complex, multi-step tasks'
  },
  TaskOutput: {
    name: 'TaskOutput',
    category: 'orchestration',
    exposure: 'internal',
    description: 'Gets output from a background task'
  },
  TaskStop: {
    name: 'TaskStop',
    category: 'orchestration',
    exposure: 'internal',
    description: 'Stops a running background task'
  },
  TaskCreate: {
    name: 'TaskCreate',
    category: 'orchestration',
    exposure: 'internal',
    description: 'Creates a structured task'
  },
  TaskGet: { name: 'TaskGet', category: 'orchestration', exposure: 'internal', description: 'Retrieves a task by id' },
  TaskUpdate: { name: 'TaskUpdate', category: 'orchestration', exposure: 'internal', description: 'Updates a task' },
  TaskList: { name: 'TaskList', category: 'orchestration', exposure: 'internal', description: 'Lists tasks' },
  TodoWrite: {
    name: 'TodoWrite',
    category: 'orchestration',
    exposure: 'disabled',
    description: 'Creates and manages structured task lists'
  },
  ExitPlanMode: {
    name: 'ExitPlanMode',
    category: 'orchestration',
    exposure: 'internal',
    description: 'Exits plan mode and presents the plan',
    requiresUserInteraction: true
  },
  EnterPlanMode: {
    name: 'EnterPlanMode',
    category: 'orchestration',
    exposure: 'internal',
    description: 'Enters plan mode',
    requiresUserInteraction: true
  },
  // Condition-gated (workspace has .git) — see toolConditions.ts in main.
  EnterWorktree: {
    name: 'EnterWorktree',
    category: 'orchestration',
    exposure: 'internal',
    description: 'Switches into a git worktree',
    requiresUserInteraction: true
  },
  ExitWorktree: {
    name: 'ExitWorktree',
    category: 'orchestration',
    exposure: 'internal',
    description: 'Leaves the current git worktree'
  },
  AskUserQuestion: {
    name: 'AskUserQuestion',
    category: 'orchestration',
    exposure: 'internal',
    description: 'Asks the user a structured question',
    requiresUserInteraction: true
  },
  // Meta tool surfaced via ENABLE_TOOL_SEARCH; not a member of the SDK tool union.
  ToolSearch: {
    name: 'ToolSearch',
    category: 'orchestration',
    exposure: 'internal',
    description: 'Searches for available tools by name'
  },
  ListMcpResources: {
    name: 'ListMcpResources',
    category: 'orchestration',
    exposure: 'internal',
    description: 'Lists resources from connected MCP servers'
  },
  ReadMcpResource: {
    name: 'ReadMcpResource',
    category: 'orchestration',
    exposure: 'internal',
    description: 'Reads a resource from a connected MCP server'
  },
  Workflow: {
    name: 'Workflow',
    category: 'orchestration',
    exposure: 'user',
    description: 'Runs a multi-step workflow that orchestrates subagents'
  },
  CronCreate: {
    name: 'CronCreate',
    category: 'orchestration',
    exposure: 'disabled',
    description: 'Creates a scheduled (cron) task'
  },
  CronDelete: {
    name: 'CronDelete',
    category: 'orchestration',
    exposure: 'disabled',
    description: 'Deletes a scheduled (cron) task'
  },
  CronList: {
    name: 'CronList',
    category: 'orchestration',
    exposure: 'disabled',
    description: 'Lists scheduled (cron) tasks'
  },
  ScheduleWakeup: {
    name: 'ScheduleWakeup',
    category: 'orchestration',
    exposure: 'disabled',
    description: 'Schedules a wakeup for the session'
  },
  RemoteTrigger: {
    name: 'RemoteTrigger',
    category: 'orchestration',
    exposure: 'disabled',
    description: 'Registers a remote trigger'
  },
  Monitor: {
    name: 'Monitor',
    category: 'orchestration',
    exposure: 'disabled',
    description: 'Monitors an external condition'
  },
  PushNotification: {
    name: 'PushNotification',
    category: 'orchestration',
    exposure: 'disabled',
    description: 'Sends a push notification'
  },
  // Agent-teams tools — runtime-injected behind CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS,
  // NOT members of the SDK ToolInputSchemas union.
  SendMessage: {
    name: 'SendMessage',
    category: 'orchestration',
    exposure: 'internal',
    description: 'Sends a message to another agent in the team'
  },
  TeamCreate: {
    name: 'TeamCreate',
    category: 'orchestration',
    exposure: 'internal',
    description: 'Creates an agent team'
  },
  TeamDelete: {
    name: 'TeamDelete',
    category: 'orchestration',
    exposure: 'internal',
    description: 'Deletes an agent team'
  },

  // ── context (external / persistent context) ──────────────────────
  // Native Web* are replaced by the cherry-tools equivalents below.
  WebSearch: {
    name: 'WebSearch',
    category: 'context',
    exposure: 'disabled',
    description: 'Performs web searches with domain filtering'
  },
  WebFetch: {
    name: 'WebFetch',
    category: 'context',
    exposure: 'disabled',
    description: 'Fetches content from a specified URL'
  },

  // ── in-process MCP tools ─────────────────────────────────────────
  // web-search
  CherryWebSearch: {
    name: 'mcp__web-search__web_search',
    category: 'context',
    exposure: 'user',
    description: 'Searches the web via your configured provider',
    mcpServer: 'web-search'
  },
  CherryWebFetch: {
    name: 'mcp__web-search__web_fetch',
    category: 'context',
    exposure: 'user',
    description: 'Fetches and reads a web page',
    mcpServer: 'web-search'
  },
  // knowledge
  CherryKbSearch: {
    name: 'mcp__knowledge__kb_search',
    category: 'context',
    exposure: 'user',
    description: 'Searches your knowledge bases',
    mcpServer: 'knowledge',
    requiresKnowledgeScope: true
  },
  CherryKbList: {
    name: 'mcp__knowledge__kb_list',
    category: 'context',
    exposure: 'internal',
    description: 'Lists your knowledge bases, or outlines one base’s structure',
    mcpServer: 'knowledge',
    requiresKnowledgeScope: true
  },
  CherryKbRead: {
    name: 'mcp__knowledge__kb_read',
    category: 'context',
    exposure: 'internal',
    description: 'Reads a knowledge base document, or greps within it',
    mcpServer: 'knowledge',
    requiresKnowledgeScope: true
  },
  CherryKbManage: {
    name: 'mcp__knowledge__kb_manage',
    category: 'context',
    exposure: 'user',
    description: 'Adds, deletes, or refreshes knowledge base documents',
    mcpServer: 'knowledge',
    requiresKnowledgeScope: true
  },
  // Converts a local document (pdf/office/epub/csv/…) the ordinary text tools cannot read. Its own
  // toggle because it reads local files outside the workspace, so disabling Read must not leave a
  // second, unrelated door open.
  CherryToMarkdown: {
    name: 'mcp__files__to_markdown',
    category: 'file',
    exposure: 'user',
    description: 'Markdown is easier for the agent to read',
    mcpServer: 'files'
  },
  // schedules / notifications
  CherryCron: {
    name: 'mcp__schedules__cron',
    category: 'orchestration',
    exposure: 'user',
    description: 'Manages the in-app scheduler',
    mcpServer: 'schedules'
  },
  // notify is user-exposed and NOT channel-gated: it self-degrades at call time (reports "no connected
  // channels") when the agent has none — see notifications.ts sendNotification. Do not re-add a
  // channel enable-predicate, or an agent can't notify in the same run it uses config to add its first channel.
  CherryNotify: {
    name: 'mcp__schedules__notify',
    category: 'orchestration',
    exposure: 'user',
    description: 'Sends a notification through a connected channel',
    mcpServer: 'schedules'
  },
  // workspace
  CherryConfig: {
    name: 'mcp__workspace__config',
    category: 'orchestration',
    exposure: 'user',
    description: 'Inspects and manages this agent configuration and channels',
    mcpServer: 'workspace'
  },
  // image-generation (requires per-call approval and returns a setup note when no painting model is set)
  CherryGenerateImage: {
    name: 'mcp__image-generation__generate_image',
    category: 'media',
    exposure: 'user',
    description: 'Generates an image from a text prompt using your configured painting model',
    mcpServer: 'image-generation'
  },
  // Mini App authoring (#21646): validate/preview/status/close agent-authored Mini Apps.
  // Preview runs are isolated by construction (own runtime id, partition and temporary tree),
  // and install/pin are deliberately absent from the tool — consent stays with the renderer's
  // consent cards, so no per-call approval is needed here.
  CherryMiniApp: {
    name: 'mcp__workspace__mini_app',
    category: 'orchestration',
    exposure: 'user',
    description: 'Validates, previews, inspects and closes agent-authored Mini Apps',
    mcpServer: 'workspace'
  },
  // Drives the one preview page mini_app opened — useless without it, so it follows the
  // visible "Mini App" toggle (dependsOn mini_app), mirroring the kb_read pattern.
  CherryMiniappBrowser: {
    name: 'mcp__workspace__miniapp-browser',
    category: 'orchestration',
    exposure: 'internal',
    description: 'Operates the bound Mini App preview page (snapshot, click, type, wait, logs, screenshots)',
    dependsOn: ['mcp__workspace__mini_app'],
    mcpServer: 'workspace'
  },
  // workspace (cross-session memory)
  AgentMemory: {
    name: 'mcp__workspace__memory',
    category: 'context',
    exposure: 'user',
    description: 'Stores and recalls cross-session memory',
    mcpServer: 'workspace'
  },
  // extensions (marketplace discovery + install)
  SearchSkills: {
    name: 'mcp__extensions__search_skills',
    category: 'context',
    exposure: 'internal',
    description: 'Searches the skill marketplace',
    mcpServer: 'extensions'
  },
  InstallSkill: {
    name: 'mcp__extensions__install_skill',
    category: 'context',
    exposure: 'internal',
    description: 'Installs a marketplace skill into the library',
    mcpServer: 'extensions'
  }
} as const satisfies Record<string, ClaudeToolDescriptorDef>

export type ClaudeToolKey = keyof typeof CLAUDE_TOOL_REGISTRY

export const CLAUDE_TOOL_DEFS: readonly ClaudeToolDescriptorDef[] = Object.values(CLAUDE_TOOL_REGISTRY)

const CLAUDE_TOOL_DEF_BY_NAME = new Map(CLAUDE_TOOL_DEFS.map((def) => [def.name, def]))

/** Intrinsic tool capability used by the runtime's headless guard; no parallel name list. */
export function claudeToolRequiresUserInteraction(toolName: string): boolean {
  return CLAUDE_TOOL_DEF_BY_NAME.get(toolName)?.requiresUserInteraction === true
}

/** A tool is an in-process MCP tool iff it declares a hosting server. */
export const isMcpTool = (def: ClaudeToolDescriptorDef): boolean => def.mcpServer !== undefined

/**
 * MCP wire names of the in-process knowledge-base tools (kb_search / kb_read / kb_list /
 * kb_manage). The edit-dialog catalog uses this set; cherryKnowledgeTools maintains the
 * corresponding bare runtime names, with a drift test keeping the two surfaces aligned.
 */
export const CLAUDE_KNOWLEDGE_TOOL_NAMES: ReadonlySet<string> = new Set(
  CLAUDE_TOOL_DEFS.filter((def) => def.requiresKnowledgeScope).map((def) => def.name)
)

/**
 * Descriptors for the canUseTool / catalog policy layer: every non-disabled SDK tool.
 * Disabled tools are omitted (they are hard-blocked via disallowedTools and never invoked).
 */
export function claudeRegistrySdkDescriptors(): ClaudeToolDescriptor[] {
  return CLAUDE_TOOL_DEFS.filter((def) => !isMcpTool(def) && def.exposure !== 'disabled').map((def) => ({
    id: def.name,
    name: def.name,
    description: def.description,
    origin: 'builtin'
  }))
}

/** Display order of category sections in the edit-dialog tool catalog. */
export const CLAUDE_TOOL_CATEGORIES: readonly ClaudeToolCategory[] = [
  'file',
  'shell',
  'search',
  'context',
  'orchestration',
  'media'
]

export interface ClaudeUserFacingTool {
  key: ClaudeToolKey
  /** Runtime tool name == write-back id into `disabledTools`. */
  name: string
  /** Unqualified tool name for localized presentation. */
  localName: string
  category: ClaudeToolCategory
  description: string
}

/**
 * The tools shown in the edit-dialog catalog (exposure `user`), across SDK + in-process MCP.
 * `internal` / condition-gated / `disabled` tools are intentionally hidden from the UI.
 */
export function claudeUserFacingTools(): ClaudeUserFacingTool[] {
  return (Object.entries(CLAUDE_TOOL_REGISTRY) as [ClaudeToolKey, ClaudeToolDescriptorDef][])
    .filter(([, def]) => def.exposure === 'user')
    .map(([key, def]) => ({
      key,
      name: def.name,
      localName: parseFunctionCallToolName(def.name)?.toolPart ?? def.name,
      category: def.category,
      description: def.description
    }))
}
