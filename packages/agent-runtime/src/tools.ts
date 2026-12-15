import * as z from 'zod'

export { asBoolean, asNumber, asString, asStringArray, isPlainRecord, nonEmptyString } from './typeGuards'

// ---------------------------------------------------------------------------
// Unified approval option & prompt carrier (decoupled from tool input args)
// ---------------------------------------------------------------------------

export const ToolApprovalDecisionSchema = z.enum(['accept', 'acceptForSession', 'acceptAlways', 'decline', 'cancel'])
export type ToolApprovalDecision = z.infer<typeof ToolApprovalDecisionSchema>

export const ToolApprovalOptionLabelSchema = z.enum([
  'allow',
  'allow_once',
  'allow_session',
  'allow_always',
  'allow_always_target',
  'allow_always_host',
  'deny',
  'deny_always',
  'deny_always_host',
  'cancel'
])
export type ToolApprovalOptionLabel = z.infer<typeof ToolApprovalOptionLabelSchema>

export const ToolApprovalOptionSchema = z.object({
  optionId: z.string(),
  decision: ToolApprovalDecisionSchema,
  label: ToolApprovalOptionLabelSchema.optional(),
  labelTarget: z.string().optional(),
  name: z.string(),
  persistent: z.literal(true).optional(),
  warning: z.string().optional()
})
export type ToolApprovalOption = z.infer<typeof ToolApprovalOptionSchema>

export const ToolApprovalPromptSchema = z.object({
  options: z.array(ToolApprovalOptionSchema)
})
export type ToolApprovalPrompt = z.infer<typeof ToolApprovalPromptSchema>

export function isAllowApprovalDecision(decision: ToolApprovalDecision): boolean {
  return decision === 'accept' || decision === 'acceptForSession' || decision === 'acceptAlways'
}

// ---------------------------------------------------------------------------
// Shared primitives & Tier 2 structured generic blocks
// ---------------------------------------------------------------------------

export const ToolCallStatusSchema = z.enum(['pending', 'in_progress', 'completed', 'failed'])
export type ToolCallStatus = z.infer<typeof ToolCallStatusSchema>

export const SubagentControlActionSchema = z.enum(['message', 'wait', 'resume', 'interrupt', 'stop', 'list'])
export type SubagentControlAction = z.infer<typeof SubagentControlActionSchema>

export const ToolCategorySchema = z.enum(['file', 'shell', 'search', 'web', 'subagent', 'plan', 'other'])
export type ToolCategory = z.infer<typeof ToolCategorySchema>

export const ToolLocationSchema = z.object({
  path: z.string(),
  line: z.number().nullish()
})
export type ToolLocation = z.infer<typeof ToolLocationSchema>

export const ToolDiffHunkSchema = z.object({
  oldString: z.string().optional(),
  newString: z.string(),
  oldStartLine: z.number().int().positive().optional(),
  newStartLine: z.number().int().positive().optional()
})
export type ToolDiffHunk = z.infer<typeof ToolDiffHunkSchema>

export const ToolTerminalStateSchema = z.object({
  id: z.string().optional(),
  output: z.string().optional(),
  truncated: z.boolean().optional(),
  exitCode: z.number().optional(),
  signal: z.string().optional()
})
export type ToolTerminalState = z.infer<typeof ToolTerminalStateSchema>

export const ToolContentBlockSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('markdown'), text: z.string() }),
  z.object({ type: z.literal('code'), code: z.string(), language: z.string().optional() }),
  z.object({
    type: z.literal('diff'),
    path: z.string(),
    oldText: z.string().nullish(),
    newText: z.string(),
    oldStartLine: z.number().int().positive().optional(),
    newStartLine: z.number().int().positive().optional()
  }),
  z.object({
    type: z.literal('terminal'),
    terminalId: z.string(),
    output: z.string().optional(),
    truncated: z.boolean().optional(),
    exitCode: z.number().optional(),
    signal: z.string().optional()
  }),
  z.object({ type: z.literal('media'), block: z.unknown() }),
  z.object({ type: z.literal('subagent_link'), sessionId: z.string(), title: z.string().optional() })
])
export type ToolContentBlock = z.infer<typeof ToolContentBlockSchema>

const commonToolFields = {
  rawName: z.string().optional(),
  title: z.string().optional(),
  status: ToolCallStatusSchema.optional(),
  turnEnded: z.boolean().optional(),
  output: z.unknown().optional()
}

// ---------------------------------------------------------------------------
// Tier 1: Core semantic tool calls (cross-harness aligned)
// ---------------------------------------------------------------------------

export const ToolEditEntrySchema = z.object({
  oldString: z.string(),
  newString: z.string(),
  oldStartLine: z.number().int().positive().optional(),
  newStartLine: z.number().int().positive().optional(),
  replaceAll: z.boolean().optional()
})
export type ToolEditEntry = z.infer<typeof ToolEditEntrySchema>

export const ToolAskUserQuestionOptionSchema = z.object({
  id: z.string().optional(),
  label: z.string(),
  description: z.string().optional(),
  preview: z.string().optional()
})
export type ToolAskUserQuestionOption = z.infer<typeof ToolAskUserQuestionOptionSchema>

export const ToolAskUserQuestionItemSchema = z.object({
  id: z.string().optional(),
  question: z.string(),
  header: z.string(),
  options: z.array(ToolAskUserQuestionOptionSchema),
  multiSelect: z.boolean().default(false),
  allowCustomAnswer: z.boolean().optional()
})
export type ToolAskUserQuestionItem = z.infer<typeof ToolAskUserQuestionItemSchema>

export const ToolTodoItemSchema = z.object({
  content: z.string(),
  status: z.enum(['pending', 'in_progress', 'completed']),
  activeForm: z.string().optional(),
  priority: z.string().optional()
})
export type ToolTodoItem = z.infer<typeof ToolTodoItemSchema>

export const CanonicalCoreToolCallSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('read'),
    filePath: z.string().optional(),
    offset: z.number().optional(),
    limit: z.number().optional(),
    ...commonToolFields
  }),
  z.object({
    kind: z.literal('write'),
    filePath: z.string().optional(),
    content: z.string().optional(),
    ...commonToolFields
  }),
  z.object({
    kind: z.literal('edit'),
    filePath: z.string().optional(),
    oldString: z.string().optional(),
    newString: z.string().optional(),
    oldStartLine: z.number().int().positive().optional(),
    newStartLine: z.number().int().positive().optional(),
    replaceAll: z.boolean().optional(),
    hunks: z.array(ToolDiffHunkSchema).optional(),
    ...commonToolFields
  }),
  z.object({
    kind: z.literal('multi_edit'),
    filePath: z.string().optional(),
    edits: z.array(ToolEditEntrySchema),
    ...commonToolFields
  }),
  z.object({
    kind: z.literal('grep'),
    pattern: z.string().optional(),
    path: z.string().optional(),
    glob: z.string().optional(),
    outputMode: z.string().optional(),
    type: z.string().optional(),
    headLimit: z.number().optional(),
    multiline: z.boolean().optional(),
    ...commonToolFields
  }),
  z.object({
    kind: z.literal('glob'),
    pattern: z.string().optional(),
    path: z.string().optional(),
    ...commonToolFields
  }),
  z.object({
    kind: z.literal('shell'),
    command: z.string().optional(),
    description: z.string().optional(),
    cwd: z.string().optional(),
    timeout: z.number().optional(),
    background: z.boolean().optional(),
    terminal: ToolTerminalStateSchema.optional(),
    ...commonToolFields
  }),
  z.object({
    kind: z.literal('shell_output'),
    taskId: z.string().optional(),
    bashId: z.string().optional(),
    filter: z.string().optional(),
    block: z.boolean().optional(),
    timeout: z.number().optional(),
    ...commonToolFields
  }),
  z.object({
    kind: z.literal('web_search'),
    query: z.string().optional(),
    allowedDomains: z.array(z.string()).optional(),
    blockedDomains: z.array(z.string()).optional(),
    ...commonToolFields
  }),
  z.object({
    kind: z.literal('web_fetch'),
    url: z.string().optional(),
    urls: z.array(z.string()).optional(),
    prompt: z.string().optional(),
    ...commonToolFields
  }),
  z.object({
    kind: z.literal('ask_user_question'),
    questions: z.array(ToolAskUserQuestionItemSchema).min(1),
    answers: z.record(z.string(), z.string()).optional(),
    responseMode: z.literal('native-request').optional(),
    interviewActions: z.array(z.unknown()).optional(),
    interviewAction: z.unknown().optional(),
    elicitation: z.unknown().optional(),
    annotations: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    ...commonToolFields
  }),
  z.object({
    kind: z.literal('todo_write'),
    todos: z.array(ToolTodoItemSchema),
    ...commonToolFields
  }),
  z.object({
    kind: z.literal('exit_plan_mode'),
    plan: z.string().optional(),
    allowedPrompts: z.array(z.unknown()).optional(),
    ...commonToolFields
  }),
  z.object({
    kind: z.literal('subagent'),
    description: z.string().optional(),
    prompt: z.string().optional(),
    subagentType: z.string().optional(),
    model: z.string().optional(),
    sessionId: z.string().optional(),
    runInBackground: z.boolean().optional(),
    ...commonToolFields
  }),
  z.object({
    kind: z.literal('skill'),
    name: z.string().optional(),
    args: z.string().optional(),
    ...commonToolFields
  }),
  z.object({
    kind: z.literal('task_control'),
    action: z.enum(['create', 'get', 'update', 'list', 'output', 'stop']),
    taskId: z.string().optional(),
    subject: z.string().optional(),
    description: z.string().optional(),
    statusValue: z.string().optional(),
    rawInput: z.record(z.string(), z.unknown()).optional(),
    ...commonToolFields
  }),
  z.object({
    kind: z.literal('subagent_control'),
    action: SubagentControlActionSchema,
    targetIds: z.array(z.string()).optional(),
    targetLabel: z.string().optional(),
    message: z.string().optional(),
    model: z.string().optional(),
    ...commonToolFields
  })
])
export type CanonicalCoreToolCall = z.infer<typeof CanonicalCoreToolCallSchema>
export type SubagentControlToolCall = Extract<CanonicalCoreToolCall, { kind: 'subagent_control' }>

// ---------------------------------------------------------------------------
// Tier 2: Structured generic tool call (harness-unique / MCP / fallback)
// ---------------------------------------------------------------------------

export const GenericToolCallSchema = z.object({
  kind: z.literal('generic'),
  title: z.string(),
  name: z.string().optional(),
  category: ToolCategorySchema.optional(),
  status: ToolCallStatusSchema.optional(),
  turnEnded: z.boolean().optional(),
  locations: z.array(ToolLocationSchema).optional(),
  writtenPaths: z.array(z.string()).optional(),
  blocks: z.array(ToolContentBlockSchema).optional(),
  args: z.unknown().optional(),
  output: z.unknown().optional()
})
export type GenericToolCall = z.infer<typeof GenericToolCallSchema>

// ---------------------------------------------------------------------------
// Tier 3: Namespaced custom extension (app built-ins & bespoke harness UIs)
// ---------------------------------------------------------------------------

export const CustomToolTypeSchema = z.string().regex(/^[a-z0-9_-]+:[a-zA-Z0-9_.-]+$/)

export const CustomToolCallSchema = z.object({
  kind: z.literal('custom'),
  customType: CustomToolTypeSchema,
  payload: z.unknown(),
  output: z.unknown().optional(),
  status: ToolCallStatusSchema.optional(),
  turnEnded: z.boolean().optional(),
  fallback: GenericToolCallSchema
})
export type CustomToolCall = z.infer<typeof CustomToolCallSchema>

export const CanonicalToolCallSchema = z.union([
  CanonicalCoreToolCallSchema,
  GenericToolCallSchema,
  CustomToolCallSchema
])
export type CanonicalToolCall = z.infer<typeof CanonicalToolCallSchema>

// ---------------------------------------------------------------------------
// Pure canonical inspection & incremental delta helpers
// ---------------------------------------------------------------------------

export interface ToolTerminalDelta {
  toolCallId: string
  terminalId: string
  drop: number
  append: string
  truncated: boolean
}

export function extractCanonicalWrittenPaths(tool: CanonicalToolCall): string[] {
  if (tool.status === 'failed') return []
  switch (tool.kind) {
    case 'write':
    case 'edit':
    case 'multi_edit':
      return tool.filePath?.trim() ? [tool.filePath.trim()] : []
    case 'custom':
      return extractCanonicalWrittenPaths(tool.fallback)
    case 'generic': {
      const seen = new Set<string>()
      const add = (value: string | undefined) => {
        const trimmed = value?.trim()
        if (trimmed) seen.add(trimmed)
      }
      if (tool.writtenPaths !== undefined) {
        for (const path of tool.writtenPaths) add(path)
      } else {
        for (const block of tool.blocks ?? []) {
          if (block.type === 'diff') add(block.path)
        }
      }
      return Array.from(seen)
    }
    default:
      return []
  }
}

export function getCanonicalToolDisplayTitle(tool: CanonicalToolCall): string | undefined {
  switch (tool.kind) {
    case 'generic':
      return tool.title.trim() || tool.name?.trim() || undefined
    case 'custom':
      return tool.fallback.title.trim() || tool.fallback.name?.trim() || tool.customType
    default:
      return tool.title?.trim() || tool.rawName?.trim() || undefined
  }
}

export function patchCanonicalTerminalDelta(
  tool: CanonicalToolCall,
  delta: Pick<ToolTerminalDelta, 'terminalId' | 'drop' | 'append' | 'truncated'>
): CanonicalToolCall | undefined {
  if (!Number.isSafeInteger(delta.drop) || delta.drop < 0) return undefined
  if (tool.kind === 'shell') {
    const current = tool.terminal
    const existingOutput = current?.output ?? ''
    if (current?.id && current.id !== delta.terminalId) return undefined
    if (delta.drop > existingOutput.length) return undefined
    return {
      ...tool,
      terminal: {
        ...current,
        id: delta.terminalId,
        output: existingOutput.slice(delta.drop) + delta.append,
        truncated: delta.truncated
      }
    }
  }
  if (tool.kind === 'generic' && tool.blocks?.length) {
    let updated = false
    const blocks = tool.blocks.map((block) => {
      if (block.type !== 'terminal' || block.terminalId !== delta.terminalId) return block
      const old = block.output ?? ''
      if (delta.drop > old.length) return block
      updated = true
      return {
        ...block,
        output: old.slice(delta.drop) + delta.append,
        truncated: delta.truncated
      }
    })
    return updated ? { ...tool, blocks } : undefined
  }
  if (tool.kind === 'custom') {
    const patchedFallback = patchCanonicalTerminalDelta(tool.fallback, delta)
    if (!patchedFallback || patchedFallback.kind !== 'generic') return undefined
    return { ...tool, fallback: patchedFallback }
  }
  return undefined
}

function omitToolOutput<T extends object>(value: T): T {
  if (!('output' in value)) return value
  const copy = { ...value }
  delete (copy as { output?: unknown }).output
  return copy
}

export function stripCanonicalToolOutput<T extends CanonicalToolCall>(canonical: T): T {
  const withoutOutput = omitToolOutput(canonical)
  if (withoutOutput.kind === 'custom' && withoutOutput.fallback && 'output' in withoutOutput.fallback) {
    return { ...withoutOutput, fallback: omitToolOutput(withoutOutput.fallback) }
  }
  return withoutOutput
}

const UNSAFE_SHELL_TOKEN_RE = /[\s"'\\$`|&;<>()!*?[\]{}~#]/

function quoteShellToken(token: string): string {
  if (token.length === 0) return "''"
  if (!UNSAFE_SHELL_TOKEN_RE.test(token)) return token
  return `'${token.replaceAll("'", "'\\''")}'`
}

const UNIFIED_DIFF_HUNK_LINE_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/
const UNIFIED_DIFF_HEADER_RE = new RegExp(UNIFIED_DIFF_HUNK_LINE_RE.source, 'm')

function buildParsedHunk(current: {
  oldLines: string[]
  newLines: string[]
  oldStartLine?: number
  newStartLine?: number
}): ToolDiffHunk {
  return {
    oldString: current.oldLines.join('\n'),
    newString: current.newLines.join('\n'),
    ...(current.oldStartLine !== undefined && { oldStartLine: current.oldStartLine }),
    ...(current.newStartLine !== undefined && { newStartLine: current.newStartLine })
  }
}

/** Splits unified diff text containing one or more `@@` hunks into structured `{ oldString, newString }` pairs with 1-based offsets. */
export function parseUnifiedDiffHunks(diffText: string): ToolDiffHunk[] | null {
  if (!UNIFIED_DIFF_HEADER_RE.test(diffText)) return null
  const lines = diffText.split(/\r?\n/)
  const hunks: ToolDiffHunk[] = []
  let current: { oldLines: string[]; newLines: string[]; oldStartLine?: number; newStartLine?: number } | null = null

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const headerMatch = UNIFIED_DIFF_HUNK_LINE_RE.exec(line)
    if (headerMatch) {
      if (current) hunks.push(buildParsedHunk(current))
      const oldStart = Number.parseInt(headerMatch[1], 10)
      const newStart = Number.parseInt(headerMatch[2], 10)
      current = {
        oldLines: [],
        newLines: [],
        ...(oldStart >= 1 && { oldStartLine: oldStart }),
        ...(newStart >= 1 && { newStartLine: newStart })
      }
      continue
    }
    if (!current) continue
    if (i === lines.length - 1 && line === '') continue
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line === '\\ No newline at end of file'
    ) {
      continue
    }
    if (line.startsWith('-')) {
      current.oldLines.push(line.slice(1))
    } else if (line.startsWith('+')) {
      current.newLines.push(line.slice(1))
    } else if (line.startsWith(' ')) {
      const text = line.slice(1)
      current.oldLines.push(text)
      current.newLines.push(text)
    } else {
      current.oldLines.push(line)
      current.newLines.push(line)
    }
  }

  if (current) hunks.push(buildParsedHunk(current))
  return hunks.length > 0 ? hunks : null
}

/** Normalizes a raw hunk, parsing unified diff text in `newString` when `oldString` is absent. */
export function normalizeToolDiffHunks(hunk: {
  oldString?: string
  newString?: string
  oldStartLine?: number
  newStartLine?: number
}): ToolDiffHunk[] {
  if (hunk.oldString === undefined && typeof hunk.newString === 'string') {
    const parsed = parseUnifiedDiffHunks(hunk.newString)
    if (parsed) return parsed
  }
  return [
    {
      oldString: hunk.oldString ?? '',
      newString: hunk.newString ?? '',
      ...(hunk.oldStartLine !== undefined && hunk.oldStartLine >= 1 && { oldStartLine: hunk.oldStartLine }),
      ...(hunk.newStartLine !== undefined && hunk.newStartLine >= 1 && { newStartLine: hunk.newStartLine })
    }
  ]
}

export function formatShellCommandArgv(command: string, args?: readonly string[]): string {
  if (!args?.length) return command
  return [quoteShellToken(command), ...args.map(quoteShellToken)].join(' ')
}
