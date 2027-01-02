import type { CodemodeToolDetails, CodemodeToolInput } from '@earendil-works/pi-durable/codemode'
import type {
  BashToolInput,
  EditToolDetails,
  EditToolInput,
  PowerShellToolInput,
  ReadToolDetails,
  ReadToolInput,
  WriteToolInput
} from '@earendil-works/pi-durable/tools'

import {
  asBoolean,
  asNumber,
  asString,
  type CanonicalToolCall,
  type GenericToolCall,
  isPlainRecord,
  nonEmptyString,
  type ToolEditEntry,
  type ToolTodoItem
} from '@cherrystudio/agent-runtime/tools'

interface PiTodoWriteInput {
  todos: Array<{
    content: string
    status: 'pending' | 'in_progress' | 'completed'
    activeForm?: string
    priority?: string
  }>
}

interface PiSubagentInput {
  description: string
  prompt: string
  fork?: boolean
  background?: boolean
  model?: string
}

interface PiMessageSubagentInput {
  id: string
  message: string
}

interface PiStopSubagentInput {
  id: string
}

type PiGetGoalInput = Record<string, never>

interface PiCreateGoalInput {
  objective: string
  max_goal_rounds?: number
  budget_tokens?: number
  budget_usd?: number
}

interface PiUpdateGoalInput {
  goal_id: string
  revision: number
  action: 'edit' | 'pause' | 'resume' | 'complete' | 'blocked'
  objective?: string
  max_goal_rounds?: number
  budget_tokens?: number
  budget_usd?: number
  blocked_reason?: string
  evidence?: string
}

interface PiVccRecallInput {
  query?: string
  range?: [number, number]
  expand?: number[]
  page?: number
  scope?: 'lineage' | 'all'
  mode?: 'hybrid' | 'touched'
}

interface PiToolSearchInput {
  query: string
  limit?: number
}

interface PiExitPlanModeInput {
  plan?: string
}

interface PiSkillInput {
  skill?: string
  name?: string
  args?: string
}

interface PiBuiltinToolMap {
  read: { input: ReadToolInput; output: ReadToolDetails | string }
  write: { input: WriteToolInput; output: unknown }
  edit: { input: EditToolInput; output: EditToolDetails | string }
  bash: { input: BashToolInput & { description?: string; cwd?: string }; output: unknown }
  pwsh: { input: PowerShellToolInput & { description?: string; cwd?: string }; output: unknown }
  powershell: { input: PowerShellToolInput & { description?: string; cwd?: string }; output: unknown }
  subagent: { input: PiSubagentInput; output: unknown }
  subagent_fork: { input: PiSubagentInput; output: unknown }
  message_subagent: { input: PiMessageSubagentInput; output: unknown }
  stop_subagent: { input: PiStopSubagentInput; output: unknown }
  todo_write: { input: PiTodoWriteInput; output: unknown }
  exit_plan_mode: { input: PiExitPlanModeInput; output: unknown }
  skill: { input: PiSkillInput; output: unknown }
  get_goal: { input: PiGetGoalInput; output: unknown }
  create_goal: { input: PiCreateGoalInput; output: unknown }
  update_goal: { input: PiUpdateGoalInput; output: unknown }
  vcc_recall: { input: PiVccRecallInput; output: unknown }
  tool_search: { input: PiToolSearchInput; output: unknown }
  codemode: { input: CodemodeToolInput & { description?: string }; output: CodemodeToolDetails | string }
  tool_exec: { input: CodemodeToolInput & { description?: string }; output: CodemodeToolDetails | string }
}

type PiBuiltinToolName = keyof PiBuiltinToolMap

type PiBuiltinToolCall = {
  [K in PiBuiltinToolName]: {
    name: K
    input: Partial<PiBuiltinToolMap[K]['input']>
    output?: PiBuiltinToolMap[K]['output']
  }
}[PiBuiltinToolName]

const PI_BUILTIN_TOOL_NAMES = new Set<string>([
  'read',
  'write',
  'edit',
  'bash',
  'pwsh',
  'powershell',
  'subagent',
  'subagent_fork',
  'message_subagent',
  'stop_subagent',
  'todo_write',
  'exit_plan_mode',
  'skill',
  'get_goal',
  'create_goal',
  'update_goal',
  'vcc_recall',
  'tool_search',
  'codemode',
  'tool_exec'
] satisfies PiBuiltinToolName[])

export const PI_CODING_PATH_ALIASES: Readonly<Record<string, string>> = {
  file_path: 'path',
  filePath: 'path',
  filename: 'path',
  file: 'path',
  absolute_path: 'path'
}

export const PI_READ_ARG_ALIASES: Readonly<Record<string, string>> = {
  ...PI_CODING_PATH_ALIASES,
  start_line: 'offset',
  startLine: 'offset',
  line: 'offset',
  lines: 'limit',
  max_lines: 'limit',
  maxLines: 'limit'
}

export const PI_WRITE_ARG_ALIASES: Readonly<Record<string, string>> = {
  ...PI_CODING_PATH_ALIASES,
  contents: 'content',
  text: 'content',
  data: 'content'
}

export const PI_EDIT_ENTRY_ARG_ALIASES: Readonly<Record<string, string>> = {
  old_string: 'oldText',
  new_string: 'newText',
  old_str: 'oldText',
  new_str: 'newText',
  old: 'oldText',
  new: 'newText'
}

export const PI_SHELL_ARG_ALIASES: Readonly<Record<string, string>> = {
  cmd: 'command',
  script: 'command',
  timeout_seconds: 'timeout',
  timeoutSeconds: 'timeout',
  timeout_sec: 'timeout'
}

export const PI_SHELL_BACKGROUND_ARG_ALIASES: Readonly<Record<string, string>> = {
  runInBackground: 'run_in_background',
  background: 'run_in_background'
}

const NUMERIC_STRING_RE = /^-?\d+(?:\.\d+)?$/

/**
 * Copy a plain argument object while mapping alias keys onto canonical names without mutating the
 * input. Existing non-undefined canonical keys always take precedence over aliases.
 */
export function aliasPiToolArgs(args: unknown, map: Readonly<Record<string, string>>): unknown {
  if (!isPlainRecord(args)) return args
  const out: Record<string, unknown> = { ...args }
  for (const [from, to] of Object.entries(map)) {
    if (!(from in out)) continue
    if (!(to in out) || out[to] === undefined) out[to] = out[from]
    delete out[from]
  }
  return out
}

function asAliasedNumber(value: unknown): number | undefined {
  const numeric = asNumber(value)
  if (numeric !== undefined) return numeric
  if (typeof value === 'string' && NUMERIC_STRING_RE.test(value)) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function isPiBuiltinToolName(name: string): name is PiBuiltinToolName {
  return PI_BUILTIN_TOOL_NAMES.has(name)
}

function normalizeTodoItems(raw: PiTodoWriteInput['todos'] | undefined): ToolTodoItem[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((entry) => {
    if (!isPlainRecord(entry) || typeof entry.content !== 'string') return []
    const status =
      entry.status === 'in_progress' || entry.status === 'completed' || entry.status === 'pending'
        ? entry.status
        : 'pending'
    return [
      {
        content: entry.content,
        status,
        ...(typeof entry.activeForm === 'string' && { activeForm: entry.activeForm }),
        ...(typeof entry.priority === 'string' && { priority: entry.priority })
      }
    ]
  })
}

type PiParsedDiffHunk = {
  oldString: string
  newString: string
  oldStartLine?: number
  newStartLine?: number
}

const PI_PATCH_HUNK_LINE_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/
const PI_PATCH_HEADER_RE = new RegExp(PI_PATCH_HUNK_LINE_RE.source, 'm')

function buildPiDiffHunk(current: {
  oldLines: string[]
  newLines: string[]
  oldStartLine?: number
  newStartLine?: number
}): PiParsedDiffHunk {
  return {
    oldString: current.oldLines.join('\n'),
    newString: current.newLines.join('\n'),
    ...(current.oldStartLine !== undefined && { oldStartLine: current.oldStartLine }),
    ...(current.newStartLine !== undefined && { newStartLine: current.newStartLine })
  }
}

const MAX_PARSED_PATCH_CHARS = 512 * 1024
const MAX_PARSED_PATCH_LINE_CHARS = 16 * 1024
const MAX_FALLBACK_EDIT_CHARS = 64 * 1024

function hasOversizedLine(text: string, patch: boolean): boolean {
  let start = 0
  while (start < text.length) {
    const newline = text.indexOf('\n', start)
    const end = newline === -1 ? text.length : newline
    const length = end - start - Number(text[end - 1] === '\r')
    const first = text[start]
    const marker = patch && (first === ' ' || first === '+' || first === '-') ? 1 : 0
    if (length - marker > MAX_PARSED_PATCH_LINE_CHARS) return true
    start = end + 1
  }
  return false
}

export function hasOversizedPatchLine(text: string): boolean {
  return hasOversizedLine(text, true)
}

// Pi repairs a copy of the arguments. The committed call still contains the original input.
function extractFallbackEdits(input: Record<string, unknown>, completed: boolean) {
  let raw = input.edits
  if (typeof raw === 'string') {
    if (completed && raw.length > MAX_FALLBACK_EDIT_CHARS * 2) return { omitted: true } as const
    try {
      raw = JSON.parse(raw)
    } catch {
      raw = undefined
    }
  }
  const entries: unknown[] = Array.isArray(raw) ? raw : isPlainRecord(raw) ? [raw] : []
  const edits: ToolEditEntry[] = []
  let remaining = MAX_FALLBACK_EDIT_CHARS
  // Process top-level arguments last without copying or mutating the input array.
  for (let i = 0; i <= entries.length; i++) {
    const entry = i === entries.length ? input : entries[i]
    if (!isPlainRecord(entry)) continue
    const aliasedEntry = aliasPiToolArgs(entry, PI_EDIT_ENTRY_ARG_ALIASES) as Record<string, unknown>
    const oldString = asString(aliasedEntry.oldText)
    const newString = asString(aliasedEntry.newText)
    remaining -= (oldString?.length ?? 0) + (newString?.length ?? 0)
    if (
      completed &&
      (remaining < 0 || hasOversizedLine(oldString ?? '', false) || hasOversizedLine(newString ?? '', false))
    ) {
      return { omitted: true } as const
    }
    const replaceAll = asBoolean(entry.replaceAll ?? entry.replace_all)
    const flags = replaceAll !== undefined ? { replaceAll } : {}
    if (input.edits === undefined) {
      const edit = {
        ...(oldString !== undefined && { oldString }),
        ...(newString !== undefined && { newString }),
        ...flags
      }
      return { omitted: false, edit } as const
    }
    if (oldString !== undefined && newString !== undefined && (oldString || newString)) {
      edits.push({ oldString, newString, ...flags })
    }
  }
  return { omitted: false, edits } as const
}

function parsePiUnifiedPatch(patchText: string) {
  let additions = 0
  let deletions = 0
  if (patchText.length > MAX_PARSED_PATCH_CHARS || hasOversizedPatchLine(patchText)) return null
  if (!PI_PATCH_HEADER_RE.test(patchText)) return null
  const lines = patchText.split(/\r?\n/)
  const hunks: PiParsedDiffHunk[] = []
  let current: {
    oldLines: string[]
    newLines: string[]
    oldRemaining: number
    newRemaining: number
    oldStartLine?: number
    newStartLine?: number
  } | null = null

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const headerMatch = PI_PATCH_HUNK_LINE_RE.exec(line)
    if (headerMatch) {
      if (current) hunks.push(buildPiDiffHunk(current))
      const oldStart = Number.parseInt(headerMatch[1], 10)
      const oldCount = headerMatch[2] !== undefined ? Number.parseInt(headerMatch[2], 10) : 1
      const newStart = Number.parseInt(headerMatch[3], 10)
      const newCount = headerMatch[4] !== undefined ? Number.parseInt(headerMatch[4], 10) : 1
      current = {
        oldLines: [],
        newLines: [],
        oldRemaining: oldCount,
        newRemaining: newCount,
        ...(oldStart >= 1 && { oldStartLine: oldStart }),
        ...(newStart >= 1 && { newStartLine: newStart })
      }
      continue
    }
    if (!current) continue
    if (i === lines.length - 1 && line === '') continue
    if (line === '\\ No newline at end of file') continue
    // End the active hunk at a new file header without dropping deleted `-- ` or added `++ ` lines inside a hunk.
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('Index: ') ||
      (current.oldRemaining === 0 &&
        current.newRemaining === 0 &&
        line.startsWith('--- ') &&
        lines[i + 1]?.startsWith('+++ ') &&
        PI_PATCH_HUNK_LINE_RE.test(lines[i + 2] ?? ''))
    ) {
      hunks.push(buildPiDiffHunk(current))
      current = null
      continue
    }
    if (line.startsWith('-')) {
      deletions++
      current.oldLines.push(line.slice(1))
      if (current.oldRemaining > 0) current.oldRemaining--
    } else if (line.startsWith('+')) {
      additions++
      current.newLines.push(line.slice(1))
      if (current.newRemaining > 0) current.newRemaining--
    } else {
      const text = line.startsWith(' ') ? line.slice(1) : line
      current.oldLines.push(text)
      current.newLines.push(text)
      if (current.oldRemaining > 0) current.oldRemaining--
      if (current.newRemaining > 0) current.newRemaining--
    }
  }

  if (current) hunks.push(buildPiDiffHunk(current))
  return hunks.length > 0 ? { hunks, editStats: { additions, deletions } } : null
}

function genericFallback(
  name: string,
  title: string,
  category: GenericToolCall['category'],
  args: unknown,
  output: unknown
): GenericToolCall {
  return {
    kind: 'generic',
    name,
    title,
    category,
    ...(args !== undefined && { args }),
    ...(output !== undefined && { output })
  }
}

function projectPiBuiltinToolCall(call: PiBuiltinToolCall): CanonicalToolCall {
  const { name, output } = call

  switch (call.name) {
    case 'read': {
      const normalized = aliasPiToolArgs(call.input, PI_READ_ARG_ALIASES) as Record<string, unknown>
      const filePath = nonEmptyString(normalized.path)
      const offset = asAliasedNumber(normalized.offset)
      const limit = asAliasedNumber(normalized.limit)
      return {
        kind: 'read',
        rawName: call.name,
        ...(filePath && { filePath }),
        ...(offset !== undefined && { offset }),
        ...(limit !== undefined && { limit }),
        ...(output !== undefined && { output })
      }
    }
    case 'write': {
      const normalized = aliasPiToolArgs(call.input, PI_WRITE_ARG_ALIASES) as Record<string, unknown>
      const filePath = nonEmptyString(normalized.path)
      const content = asString(normalized.content)
      return {
        kind: 'write',
        rawName: call.name,
        ...(filePath && { filePath }),
        ...(content !== undefined && { content }),
        ...(output !== undefined && { output })
      }
    }
    case 'edit': {
      const legacy = call.input as Record<string, unknown>
      const normalized = aliasPiToolArgs(legacy, PI_CODING_PATH_ALIASES) as Record<string, unknown>
      const filePath = nonEmptyString(normalized.path)
      const isErrorOutput = isPlainRecord(output) && output.isError === true
      if (!isErrorOutput && isPlainRecord(output)) {
        const details = isPlainRecord(output.details) ? output.details : output
        const patch = details.diffTruncated === true ? undefined : asString(details.patch)
        const parsed = patch ? parsePiUnifiedPatch(patch) : null
        if (parsed) {
          const { hunks: parsedHunks, editStats } = parsed
          if (Array.isArray(call.input.edits) || parsedHunks.length > 1) {
            const inputEdits = Array.isArray(call.input.edits) ? call.input.edits : []
            return {
              kind: 'multi_edit',
              editStats,
              rawName: call.name,
              ...(filePath && { filePath }),
              edits: parsedHunks.map((hunk, index) => {
                const candidate = inputEdits.length === parsedHunks.length ? inputEdits[index] : undefined
                const rawEntry: Record<string, unknown> | undefined = isPlainRecord(candidate) ? candidate : undefined
                const replaceAll = rawEntry ? asBoolean(rawEntry.replaceAll ?? rawEntry.replace_all) : undefined
                return {
                  oldString: hunk.oldString,
                  newString: hunk.newString,
                  ...(hunk.oldStartLine !== undefined && { oldStartLine: hunk.oldStartLine }),
                  ...(hunk.newStartLine !== undefined && { newStartLine: hunk.newStartLine }),
                  ...(replaceAll !== undefined && { replaceAll })
                }
              }),
              ...(output !== undefined && { output })
            }
          }
          const only = parsedHunks[0]
          const replaceAll = asBoolean(legacy.replaceAll ?? legacy.replace_all)
          return {
            kind: 'edit',
            editStats,
            rawName: call.name,
            ...(filePath && { filePath }),
            oldString: only.oldString,
            newString: only.newString,
            ...(only.oldStartLine !== undefined && { oldStartLine: only.oldStartLine }),
            ...(only.newStartLine !== undefined && { newStartLine: only.newStartLine }),
            ...(replaceAll !== undefined && { replaceAll }),
            ...(output !== undefined && { output })
          }
        }
      }
      // Approval displays the proposed text. Only completed results need a bounded fallback.
      const fallback = extractFallbackEdits(legacy, output !== undefined)
      // Requested text may differ from the actual lines replaced by fuzzy matching.
      const partial = fallback.omitted || (!isErrorOutput && output !== undefined)
      const common = {
        rawName: call.name,
        ...(filePath && { filePath }),
        ...(partial && { partial: true }),
        ...(output !== undefined && { output })
      }
      return legacy.edits !== undefined
        ? { kind: 'multi_edit', ...common, edits: fallback.edits ?? [] }
        : { kind: 'edit', ...common, ...fallback.edit }
    }
    case 'bash':
    case 'pwsh':
    case 'powershell': {
      const normalized = aliasPiToolArgs(call.input, PI_SHELL_ARG_ALIASES) as Record<string, unknown>
      const command = asString(normalized.command)
      const description = asString(call.input.description)
      const cwd = asString(call.input.cwd)
      const timeout = asAliasedNumber(normalized.timeout)
      return {
        kind: 'shell',
        rawName: call.name,
        ...(command !== undefined && { command }),
        ...(description !== undefined && { description }),
        ...(cwd !== undefined && { cwd }),
        ...(timeout !== undefined && { timeout }),
        ...(output !== undefined && { output })
      }
    }
    case 'subagent':
    case 'subagent_fork': {
      const legacy = call.input as Record<string, unknown>
      const description = nonEmptyString(call.input.description ?? legacy.title)
      const prompt = asString(call.input.prompt ?? legacy.task)
      const subagentType = nonEmptyString(legacy.subagent_type ?? legacy.role)
      const model = nonEmptyString(call.input.model)
      const runInBackground = asBoolean(legacy.background)
      const details = isPlainRecord(output) && isPlainRecord(output.details) ? output.details : undefined
      const sessionId = nonEmptyString(details?.sessionId)
      return {
        kind: 'subagent',
        rawName: call.name,
        ...(description && { description }),
        ...(prompt !== undefined && { prompt }),
        ...(subagentType && { subagentType }),
        ...(model && { model }),
        ...(runInBackground !== undefined && { runInBackground }),
        ...(sessionId && { sessionId }),
        ...(output !== undefined && { output })
      }
    }
    case 'message_subagent': {
      const sessionId = nonEmptyString(call.input.id)
      const message = asString(call.input.message)
      return {
        kind: 'subagent_control',
        rawName: call.name,
        action: 'message',
        ...(sessionId && { targetIds: [sessionId] }),
        ...(message !== undefined && { message }),
        ...(output !== undefined && { output })
      }
    }
    case 'stop_subagent': {
      const sessionId = nonEmptyString(call.input.id)
      return {
        kind: 'subagent_control',
        rawName: call.name,
        action: 'stop',
        ...(sessionId && { targetIds: [sessionId] }),
        ...(output !== undefined && { output })
      }
    }
    case 'todo_write':
      return {
        kind: 'todo_write',
        rawName: call.name,
        todos: normalizeTodoItems(call.input.todos),
        ...(output !== undefined && { output })
      }
    case 'exit_plan_mode': {
      const plan = asString(call.input.plan)
      return {
        kind: 'exit_plan_mode',
        rawName: call.name,
        ...(plan !== undefined && { plan }),
        ...(output !== undefined && { output })
      }
    }
    case 'skill': {
      const skillName = nonEmptyString(call.input.skill ?? call.input.name)
      const skillArgs = asString(call.input.args)
      return {
        kind: 'skill',
        rawName: call.name,
        ...(skillName && { name: skillName }),
        ...(skillArgs !== undefined && { args: skillArgs }),
        ...(output !== undefined && { output })
      }
    }
    case 'get_goal':
      return genericFallback(call.name, 'Get Goal', 'plan', call.input, output)
    case 'create_goal':
      return genericFallback(
        call.name,
        nonEmptyString(call.input.objective) ?? 'Create Goal',
        'plan',
        call.input,
        output
      )
    case 'update_goal':
      return genericFallback(
        call.name,
        nonEmptyString(call.input.action) ? `Update Goal (${call.input.action})` : 'Update Goal',
        'plan',
        call.input,
        output
      )
    case 'vcc_recall':
      return genericFallback(
        call.name,
        nonEmptyString(call.input.query) ?? 'Recall Context',
        'search',
        call.input,
        output
      )
    case 'tool_search':
      return genericFallback(
        call.name,
        nonEmptyString(call.input.query) ?? 'Search Tools',
        'search',
        call.input,
        output
      )
    case 'codemode':
    case 'tool_exec': {
      const code = asString(call.input.code)
      return {
        kind: 'custom',
        customType: 'pi:codemode',
        payload: call.input,
        ...(output !== undefined && { output }),
        fallback: {
          ...genericFallback(
            call.name,
            nonEmptyString(call.input.description) ?? 'Codemode',
            'shell',
            code !== undefined ? undefined : call.input,
            output
          ),
          ...(code !== undefined && {
            blocks: [{ type: 'code', code, language: 'typescript' }]
          })
        }
      }
    }
    default: {
      const _exhaustive: never = call
      return genericFallback(name, name, 'other', _exhaustive, output)
    }
  }
}

/**
 * Project a Pi Durable runtime tool call onto `@cherrystudio/agent-runtime/tools`
 * while keeping wire `toolName` (lowercase) untouched for approval & disabledTools (D8).
 */
export function projectPiToolCall(toolName: string, input: unknown, output?: unknown): CanonicalToolCall {
  if (isPiBuiltinToolName(toolName)) {
    const typedInput = isPlainRecord(input) ? input : {}
    return projectPiBuiltinToolCall({
      name: toolName,
      input: typedInput as Partial<PiBuiltinToolMap[typeof toolName]['input']>,
      output
    } as PiBuiltinToolCall)
  }
  return genericFallback(toolName, toolName, 'other', input, output)
}
