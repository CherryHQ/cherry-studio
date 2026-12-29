import type {
  ContentBlock,
  ToolCallContent,
  ToolCallLocation,
  ToolCallStatus,
  ToolKind
} from '@agentclientprotocol/sdk'

import {
  asBoolean,
  asNumber,
  asString,
  asStringArray,
  type CanonicalToolCall,
  type GenericToolCall,
  isPlainRecord,
  nonEmptyString,
  type ToolAskUserQuestionItem,
  type ToolCategory,
  type ToolContentBlock,
  type ToolTodoItem
} from '@cherrystudio/agent-runtime/tools'

import { parseAcpUnifiedDiff } from './filePatches'

export {
  asBoolean,
  asNumber,
  asString,
  asStringArray,
  isPlainRecord,
  nonEmptyString,
  type CanonicalToolCall,
  type GenericToolCall,
  type ToolCategory,
  type ToolContentBlock,
  type ToolTodoItem
}

export type {
  ContentBlock as AcpToolContentBlock,
  ToolCallContent as AcpToolCallContent,
  ToolCallLocation as AcpToolCallLocation,
  ToolCallStatus as AcpToolCallStatus,
  ToolKind as AcpToolKind
}

export { parseAcpUnifiedDiff, projectAcpV4APatch } from './filePatches'

export interface AcpTerminalDetail {
  truncated: boolean
  exitCode?: number
  signal?: string
}

export interface AcpToolCallState {
  title: string
  initialTitle?: string
  previousDiff?: Extract<ToolCallContent, { type: 'diff' }>
  name?: string
  kind?: ToolKind | null
  status?: ToolCallStatus | null
  turnEnded?: boolean
  locations?: ToolCallLocation[]
  content?: ToolCallContent[]
  rawInput?: unknown
  rawOutput?: unknown
  _meta?: Record<string, unknown>
  linkedSessionIds?: string[]
  terminals?: Record<string, string>
  terminalDetails?: Record<string, AcpTerminalDetail>
}

export function resolveAcpToolName(tool: AcpToolCallState): string | undefined {
  return nonEmptyString(tool.name) ?? nonEmptyString(tool.initialTitle) ?? nonEmptyString(tool.title)
}

export function resolveAcpSubagentSessionId(tool: AcpToolCallState, output?: unknown): string | undefined {
  const fromLinked = tool.linkedSessionIds?.find((id) => Boolean(nonEmptyString(id)))
  if (fromLinked) return nonEmptyString(fromLinked)
  for (const source of [tool.content, Array.isArray(output) ? output : undefined]) {
    if (!Array.isArray(source)) continue
    for (const item of source) {
      if (isPlainRecord(item) && item.type === 'session') {
        const sessionId = nonEmptyString(item.sessionId)
        if (sessionId) return sessionId
      }
    }
  }
  return undefined
}

const RAW_INPUT_PATH_KEYS = [
  'path',
  'Path',
  'file_path',
  'filePath',
  'TargetFile',
  'target_file',
  'old_path',
  'oldPath',
  'new_path',
  'newPath'
] as const
const RAW_INPUT_COMMAND_KEYS = ['CommandLine', 'command', 'cmd'] as const
const ASK_USER_QUESTION_NAMES = new Set(['askuserquestion', 'askuser', 'askquestion', 'question'])

export function extractAcpToolCommand(rawInput: unknown): { key: string; command: string } | undefined {
  if (!isPlainRecord(rawInput)) return undefined
  for (const key of RAW_INPUT_COMMAND_KEYS) {
    const command = rawInput[key]
    if (typeof command === 'string' && command.trim()) return { key, command }
  }
  return undefined
}

export function extractAcpToolPaths(rawInput: unknown, options?: { preserveWhitespace?: boolean }): string[] {
  if (!isPlainRecord(rawInput)) return []
  const seen = new Set<string>()
  const paths: string[] = []
  for (const key of RAW_INPUT_PATH_KEYS) {
    const value = rawInput[key]
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed) continue
    const candidate = options?.preserveWhitespace ? value : trimmed
    if (seen.has(candidate)) continue
    seen.add(candidate)
    paths.push(candidate)
  }
  return paths
}

export function isAskUserQuestionAcpToolName(name: string | undefined): boolean {
  if (!name) return false
  const stripped = name
    .trim()
    .replace(/^acp:\s*/i, '')
    .replace(/^builtin_/, '')
    .replace(/^mcp__.+?__/, '')
  const normalized = stripped.replace(/[\s_-]+/g, '').toLowerCase()
  return ASK_USER_QUESTION_NAMES.has(normalized)
}

function normalizeAskUserOption(raw: unknown) {
  if (typeof raw === 'string') {
    const label = raw.trim()
    return label ? { label } : undefined
  }
  if (!isPlainRecord(raw)) return undefined
  const label = nonEmptyString(raw.label) ?? nonEmptyString(raw.name) ?? nonEmptyString(raw.title)
  if (!label) return undefined
  const id = nonEmptyString(raw.id)
  const description = nonEmptyString(raw.description)
  const preview = nonEmptyString(raw.preview)
  const recommended = raw.recommended === true || raw.isRecommended === true || raw.is_recommended === true
  return {
    ...(id ? { id } : {}),
    label,
    ...(description ? { description } : {}),
    ...(preview ? { preview } : {}),
    ...(recommended ? { recommended: true } : {})
  }
}

function normalizeAskUserQuestion(
  raw: unknown
): { item: ToolAskUserQuestionItem; hasOptionsArray: boolean } | undefined {
  if (!isPlainRecord(raw)) return undefined
  const question = nonEmptyString(raw.question)
  if (!question) return undefined
  const id = nonEmptyString(raw.id)
  const header = nonEmptyString(raw.header) ?? nonEmptyString(raw.title) ?? question
  const hasOptionsArray = Array.isArray(raw.options)
  const options = Array.isArray(raw.options)
    ? raw.options.flatMap((entry) => {
        const option = normalizeAskUserOption(entry)
        return option ? [option] : []
      })
    : []
  const multiSelect = raw.multiSelect === true || raw.multi_select === true || raw.multiple === true
  return {
    item: {
      ...(id ? { id } : {}),
      question,
      header,
      options,
      multiSelect
    },
    hasOptionsArray
  }
}

function answerKeyForQuestion(rawKey: string, questions: readonly ToolAskUserQuestionItem[]): string {
  const trimmed = rawKey.trim()
  const matched = questions.find((q) => q.id === trimmed || q.question === trimmed || q.header === trimmed)
  return matched ? (matched.id ?? matched.question) : rawKey
}

function normalizeAnswerRecord(
  raw: Record<string, unknown>,
  questions: readonly ToolAskUserQuestionItem[]
): Record<string, string> | undefined {
  const normalized: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    let text: string | undefined
    if (typeof value === 'string') {
      text = value.trim()
    } else if (Array.isArray(value)) {
      const items = value
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim())
        .filter(Boolean)
      if (items.length > 0) text = items.join(', ')
    }
    if (!text) continue
    normalized[answerKeyForQuestion(key, questions)] = text
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined
}

function extractQuotedAnswerPairs(
  text: string,
  questions: readonly ToolAskUserQuestionItem[]
): Record<string, string> | undefined {
  const answers: Record<string, string> = {}
  const pairRegex = /"((?:[^"\\]|\\.)+)"\s*=\s*"((?:[^"\\]|\\.)*)"/g
  for (const match of text.matchAll(pairRegex)) {
    const rawKey = match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    const rawValue = match[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim()
    if (!rawValue) continue
    const trimmedKey = rawKey.trim()
    const matched = questions.find((q) => q.question === trimmedKey || q.id === trimmedKey)
    if (matched) answers[matched.id ?? matched.question] = rawValue
  }
  return Object.keys(answers).length > 0 ? answers : undefined
}

function collectAnswersFromValue(
  value: unknown,
  questions: readonly ToolAskUserQuestionItem[],
  allowPlainSingleText: boolean
): Record<string, string> | undefined {
  if (value == null) return undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (isPlainRecord(parsed)) {
          const fromJson = collectAnswersFromValue(parsed, questions, allowPlainSingleText)
          if (fromJson) return fromJson
        }
      } catch {
        // Not valid JSON; continue checking text formats below.
      }
    }
    const quoted = extractQuotedAnswerPairs(trimmed, questions)
    if (quoted) return quoted
    if (allowPlainSingleText && questions.length === 1 && !trimmed.startsWith('{')) {
      return { [questions[0].id ?? questions[0].question]: trimmed }
    }
    return undefined
  }
  if (Array.isArray(value)) {
    const merged: Record<string, string> = {}
    for (const item of value) {
      const found = collectAnswersFromValue(item, questions, allowPlainSingleText)
      if (found) Object.assign(merged, found)
    }
    return Object.keys(merged).length > 0 ? merged : undefined
  }
  if (!isPlainRecord(value)) return undefined
  if (isPlainRecord(value.answers)) {
    const fromMap = normalizeAnswerRecord(value.answers, questions)
    if (fromMap) return fromMap
  }
  if (questions.length === 1 && typeof value.answer === 'string' && value.answer.trim()) {
    return { [questions[0].id ?? questions[0].question]: value.answer.trim() }
  }
  if (value.type === 'content' && 'content' in value) {
    return collectAnswersFromValue(value.content, questions, allowPlainSingleText)
  }
  if (typeof value.text === 'string') {
    return collectAnswersFromValue(value.text, questions, allowPlainSingleText)
  }
  if (Array.isArray(value.content)) {
    return collectAnswersFromValue(value.content, questions, allowPlainSingleText)
  }
  return undefined
}

export function extractAcpAskUserQuestion(
  tool: Pick<AcpToolCallState, 'name' | 'title' | 'rawInput' | 'rawOutput' | 'content' | 'status'>,
  output?: unknown
):
  | { questions: ToolAskUserQuestionItem[]; answers?: Record<string, string>; outputAnswers?: Record<string, string> }
  | undefined {
  if (
    !isPlainRecord(tool.rawInput) ||
    !Array.isArray(tool.rawInput.questions) ||
    tool.rawInput.questions.length === 0
  ) {
    return undefined
  }
  const hasName = isAskUserQuestionAcpToolName(tool.name) || isAskUserQuestionAcpToolName(tool.title)
  const questions: ToolAskUserQuestionItem[] = []
  let anyOptionsArray = false
  for (const rawItem of tool.rawInput.questions) {
    const normalized = normalizeAskUserQuestion(rawItem)
    if (!normalized) return undefined
    questions.push(normalized.item)
    if (normalized.hasOptionsArray) anyOptionsArray = true
  }
  if (!hasName && !anyOptionsArray) return undefined

  const inputAnswers = isPlainRecord(tool.rawInput.answers)
    ? normalizeAnswerRecord(tool.rawInput.answers, questions)
    : undefined

  if (tool.status === 'failed') {
    return { questions, ...(inputAnswers && { answers: inputAnswers }) }
  }

  const allowPlainSingleText = tool.status === 'completed'
  const mergedAnswers: Record<string, string> = { ...inputAnswers }
  for (const candidate of [tool.content, tool.rawOutput, output]) {
    const found = collectAnswersFromValue(candidate, questions, allowPlainSingleText)
    if (found) Object.assign(mergedAnswers, found)
  }

  return {
    questions,
    ...(inputAnswers && { answers: inputAnswers }),
    ...(Object.keys(mergedAnswers).length > 0 && { outputAnswers: mergedAnswers })
  }
}

export function mapAcpKindToCategory(kind?: ToolKind | null): ToolCategory {
  switch (kind) {
    case 'read':
    case 'edit':
    case 'delete':
    case 'move':
      return 'file'
    case 'execute':
      return 'shell'
    case 'search':
      return 'search'
    case 'fetch':
      return 'web'
    case 'think':
    case 'switch_mode':
      return 'plan'
    case 'other':
    case null:
    case undefined:
      return 'other'
    default: {
      const _exhaustive: never = kind
      return _exhaustive
    }
  }
}

export function mapAcpContentBlocks(
  tool: AcpToolCallState,
  contentItems?: readonly ToolCallContent[]
): ToolContentBlock[] {
  const blocks: ToolContentBlock[] = []
  for (const item of contentItems ?? []) {
    if (!item || typeof item !== 'object') continue
    switch (item.type) {
      case 'diff':
        if (typeof item.path === 'string' && typeof item.newText === 'string') {
          blocks.push({
            type: 'diff',
            path: item.path,
            ...(item.oldText == null && { changeKind: 'added' as const }),
            ...(item.oldText !== undefined && { oldText: item.oldText }),
            newText: item.newText
          })
        }
        break
      case 'terminal':
        if (typeof item.terminalId === 'string') {
          const details = tool.terminalDetails?.[item.terminalId]
          const output = tool.terminals?.[item.terminalId]
          blocks.push({
            type: 'terminal',
            terminalId: item.terminalId,
            ...(output !== undefined && { output }),
            ...(details && {
              truncated: details.truncated,
              ...(details.exitCode !== undefined && { exitCode: details.exitCode }),
              ...(details.signal !== undefined && { signal: details.signal })
            })
          })
        }
        break
      case 'session':
        if (typeof item.sessionId === 'string') {
          blocks.push({ type: 'subagent_link', sessionId: item.sessionId })
        }
        break
      case 'content':
        blocks.push({ type: 'media', block: item.content satisfies ContentBlock })
        break
    }
  }
  return blocks
}

export function extractAcpTextFromOutput(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return undefined
  const chunks: string[] = []
  for (const entry of value) {
    if (!isPlainRecord(entry)) continue
    if (
      entry.type === 'content' &&
      isPlainRecord(entry.content) &&
      entry.content.type === 'text' &&
      typeof entry.content.text === 'string'
    ) {
      chunks.push(entry.content.text)
    } else if (entry.type === 'text' && typeof entry.text === 'string') {
      chunks.push(entry.text)
    }
  }
  return chunks.length > 0 ? chunks.join('\n') : undefined
}

export function normalizeAcpTodoItems(raw: unknown): ToolTodoItem[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((entry) => {
    if (!isPlainRecord(entry)) return []
    const content = nonEmptyString(entry.content) ?? nonEmptyString(entry.title) ?? nonEmptyString(entry.subject)
    if (!content) return []
    const status =
      entry.status === 'in_progress' || entry.status === 'inProgress'
        ? 'in_progress'
        : entry.status === 'completed' || entry.status === 'done'
          ? 'completed'
          : 'pending'
    return [
      {
        content,
        status,
        ...(typeof entry.activeForm === 'string' && { activeForm: entry.activeForm }),
        ...(typeof entry.priority === 'string' && { priority: entry.priority })
      }
    ]
  })
}

export function commonAcpToolFields(tool: AcpToolCallState) {
  return {
    rawName: tool.name ?? tool.title,
    title: tool.title,
    ...(tool.status && { status: tool.status }),
    ...(tool.turnEnded !== undefined && { turnEnded: tool.turnEnded })
  }
}

export function extractAcpFirstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = nonEmptyString(record[key])
    if (value) return value
  }
  return undefined
}

export function projectAcpSameFileDiffFallback(
  tool: AcpToolCallState,
  common: ReturnType<typeof commonAcpToolFields>,
  filePath: string | undefined,
  resolvedOutput: unknown
): CanonicalToolCall | undefined {
  const diffBlocks = mapAcpContentBlocks(
    tool,
    Array.isArray(resolvedOutput) && tool.rawOutput == null ? (resolvedOutput as ToolCallContent[]) : tool.content
  ).filter((b): b is Extract<ToolContentBlock, { type: 'diff' }> => b.type === 'diff')
  if (diffBlocks.length === 0) return undefined
  if (filePath && !diffBlocks.every((block) => block.path === filePath)) return undefined
  if (diffBlocks.length > 1) {
    const firstPath = diffBlocks[0].path
    if (!diffBlocks.every((block) => block.path === firstPath)) return undefined
    const targetPath = filePath ?? nonEmptyString(firstPath)
    return {
      kind: 'multi_edit',
      ...common,
      ...(targetPath && { filePath: targetPath }),
      edits: diffBlocks.map((block) => ({
        oldString: block.oldText ?? '',
        newString: block.newText,
        ...(block.oldStartLine !== undefined && { oldStartLine: block.oldStartLine }),
        ...(block.newStartLine !== undefined && { newStartLine: block.newStartLine })
      })),
      ...(resolvedOutput !== undefined && { output: resolvedOutput })
    }
  }
  const only = diffBlocks[0]
  const targetPath = filePath ?? nonEmptyString(only.path)
  if (only.oldText == null) {
    return {
      kind: 'write',
      created: true,
      ...common,
      ...(targetPath && { filePath: targetPath }),
      content: only.newText,
      ...(resolvedOutput !== undefined && { output: resolvedOutput })
    }
  }
  return {
    kind: 'edit',
    ...common,
    ...(targetPath && { filePath: targetPath }),
    oldString: only.oldText,
    newString: only.newText,
    ...(only.oldStartLine !== undefined && { oldStartLine: only.oldStartLine }),
    ...(only.newStartLine !== undefined && { newStartLine: only.newStartLine }),
    ...(resolvedOutput !== undefined && { output: resolvedOutput })
  }
}

export function resolveAcpShellFields(tool: AcpToolCallState, output?: unknown) {
  const resolvedOutput = output ?? tool.rawOutput ?? tool.content
  const blocks = mapAcpContentBlocks(
    tool,
    Array.isArray(resolvedOutput) && tool.rawOutput == null ? (resolvedOutput as ToolCallContent[]) : tool.content
  )
  const term = blocks.find((b): b is Extract<ToolContentBlock, { type: 'terminal' }> => b.type === 'terminal')
  const outputText = term?.output ?? extractAcpTextFromOutput(resolvedOutput)
  return {
    ...(term && {
      terminal: {
        id: term.terminalId,
        ...(term.output !== undefined && { output: term.output }),
        ...(term.truncated !== undefined && { truncated: term.truncated }),
        ...(term.exitCode !== undefined && { exitCode: term.exitCode }),
        ...(term.signal !== undefined && { signal: term.signal })
      }
    }),
    ...(outputText !== undefined
      ? { output: outputText }
      : resolvedOutput !== undefined && !Array.isArray(resolvedOutput)
        ? { output: resolvedOutput }
        : {})
  }
}

function isTextContentToolBlock(block: ToolContentBlock): boolean {
  return (
    block.type === 'markdown' || (block.type === 'media' && isPlainRecord(block.block) && block.block.type === 'text')
  )
}

export function acpResultRecord(value: unknown) {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return undefined
    }
  }
  return isPlainRecord(value) ? value : undefined
}

export function projectAcpFilePatch(tool: AcpToolCallState, output?: unknown): CanonicalToolCall | undefined {
  if (
    tool.kind !== 'edit' ||
    tool.status !== 'completed' ||
    !isPlainRecord(tool.rawInput) ||
    !isPlainRecord(tool.rawOutput)
  )
    return
  const details = tool.rawOutput.details
  if (!isPlainRecord(details)) return
  return projectAcpPatchResult(tool, details.patch, details.created, output)
}

export function projectAcpPatchResult(
  tool: AcpToolCallState,
  patch: unknown,
  created: unknown,
  output?: unknown
): CanonicalToolCall | undefined {
  if (tool.status !== 'completed' || !isPlainRecord(tool.rawInput)) return
  const args = tool.rawInput
  const filePath = extractAcpFirstString(args, ['path', 'file_path', 'filePath'])
  if (!filePath || tool.locations?.some((loc) => loc.path !== filePath)) return
  const common = { ...commonAcpToolFields(tool), filePath, output: output ?? tool.rawOutput }
  if (typeof args.content === 'string' && created === true)
    return { kind: 'write', ...common, content: args.content, created: true }
  if (typeof patch !== 'string') return
  const normalized = patch.replaceAll('\r\n', '\n')
  const headers = normalized.match(/^--- .*\n\+\+\+ .*$/gm)
  if (headers?.length !== 1 || headers[0] !== `--- ${filePath}\n+++ ${filePath}`) return
  const hunks = parseAcpUnifiedDiff(normalized, true)
  if (!hunks) return
  if (typeof args.content === 'string') return { kind: 'write', ...common, content: args.content, hunks }
  return { kind: 'edit', ...common, hunks, replaceAll: asBoolean(args.replaceAll ?? args.replace_all) }
}

// A completion receipt can replace the full diff supplied for approval.
export function previousAcpDiff(content: ToolCallContent[] | null | undefined) {
  const diffs = content?.filter((item) => item.type === 'diff')
  return diffs?.length === 1 && diffs[0].oldText != null ? diffs[0] : undefined
}

function withFileDiff(tool: AcpToolCallState, projected: CanonicalToolCall): CanonicalToolCall {
  if (projected.kind === 'multi_edit' && projected.edits.length === 1) {
    const entry = projected.edits[0]
    const edit = withFileDiff(tool, { kind: 'edit', filePath: projected.filePath, ...entry })
    if (edit.kind === 'edit' && edit.newStartLine !== undefined)
      return { ...projected, edits: [{ ...entry, oldStartLine: edit.oldStartLine, newStartLine: edit.newStartLine }] }
    return projected
  }
  if (tool.status !== 'completed' || (projected.kind !== 'write' && projected.kind !== 'edit')) return projected
  if (projected.hunks?.length || (projected.kind === 'edit' && projected.partial)) return projected
  if (projected.kind === 'write' && projected.created !== undefined) return projected

  const diffs = tool.content?.filter((item) => item.type === 'diff')
  if (diffs && diffs.length > 1) return projected
  const diff = diffs?.[0] ?? tool.previousDiff
  if (!diff) {
    if (tool.kind !== 'edit' || projected.kind !== 'write' || !projected.filePath) return projected
    const receipt = extractAcpTextFromOutput(tool.rawOutput ?? tool.content)
    const created = 'File created successfully at: ' + projected.filePath
    if (
      receipt === created ||
      receipt === created + ' The file state is current in your context; no need to read it back.' ||
      receipt === created + ' (file state is current in your context — no need to Read it back)'
    )
      return { ...projected, created: true }
    return projected
  }
  if (
    !diffs?.length &&
    (diff.oldText == null || !projected.filePath || (projected.kind === 'write' && projected.content !== diff.newText))
  )
    return projected
  // Pi can send a relative argument path in the diff and an absolute path in locations.
  if (projected.filePath && diff.path !== projected.filePath) {
    const paths = extractAcpToolPaths(tool.rawInput)
    const relative = diff.path.replaceAll('\\', '/').replace(/^\.\//, '')
    if (
      paths.length !== 1 ||
      paths[0] !== diff.path ||
      !projected.filePath.replaceAll('\\', '/').endsWith('/' + relative)
    )
      return projected
  }
  const filePath = projected.filePath ?? diff.path
  if (projected.kind === 'edit') {
    // Native coordinates and replacement semantics belong to the harness.
    const { oldString: before, newString: after, oldStartLine, newStartLine, replaceAll } = projected
    if (oldStartLine !== undefined || newStartLine !== undefined || replaceAll || !after || before === after)
      return projected
    const { oldText, newText } = diff
    // A location beyond both snapshots indicates a fragment with no reliable base line.
    const location = tool.locations?.find(({ path, line }) => path === filePath && line != null)?.line
    if (
      location &&
      location > 1 &&
      location > newText.split('\n').length &&
      location > (oldText ?? '').split('\n').length
    )
      return projected
    // A full ACP snapshot starts at line one. The presenter trims unchanged context.
    if (oldText != null && oldText === before && newText === after) {
      // A diff repeating a replacement argument may be just the selected fragment.
      const args = tool.rawInput
      if (
        isPlainRecord(args) &&
        (Array.isArray(args.edits) ||
          [args.old_string, args.oldString, args.oldText, args.old_text, args.old_str, args.before].includes(before))
      )
        return projected
      return { ...projected, filePath, oldStartLine: 1, newStartLine: 1 }
    }
    if (!oldText || !before) return projected
    const offset = oldText.indexOf(before)
    if (offset < 0 || oldText.lastIndexOf(before) !== offset) return projected
    // Require the exact replacement to reproduce the complete ACP snapshot.
    const prefix = oldText.slice(0, offset)
    if (prefix + after + oldText.slice(offset + before.length) !== newText) return projected
    const line = prefix.split('\n').length
    return { ...projected, filePath, oldStartLine: line, newStartLine: line }
  }
  const write = { ...projected, filePath, content: diff.newText }
  return diff.oldText == null
    ? { ...write, created: true }
    : { ...write, hunks: [{ oldString: diff.oldText, newString: diff.newText }] }
}

export function projectAcpToolCall(
  tool: AcpToolCallState,
  output?: unknown,
  specialized?: CanonicalToolCall
): CanonicalToolCall {
  // Harnesses identify the operation. The protocol can carry its final diff separately from rawOutput.
  return withFileDiff(tool, specialized ?? projectAcpToolInput(tool, output))
}

/** Project the input before completion-only file evidence is applied. */
export function projectAcpToolInput(tool: AcpToolCallState, output?: unknown): CanonicalToolCall {
  const resolvedOutput = output ?? tool.rawOutput ?? tool.content
  const rawArgs = isPlainRecord(tool.rawInput) ? tool.rawInput : undefined
  const common = commonAcpToolFields(tool)

  const askUser = extractAcpAskUserQuestion(tool, output)
  if (askUser) {
    return {
      kind: 'ask_user_question',
      ...common,
      questions: askUser.questions,
      ...((askUser.outputAnswers ?? askUser.answers) ? { answers: askUser.outputAnswers ?? askUser.answers } : {})
    }
  }

  const blocks = mapAcpContentBlocks(
    tool,
    Array.isArray(resolvedOutput) && tool.rawOutput == null ? (resolvedOutput as ToolCallContent[]) : tool.content
  )
  const diffBlocks = blocks.filter((b): b is Extract<ToolContentBlock, { type: 'diff' }> => b.type === 'diff')
  const nonTextBlocks = blocks.filter((b) => !isTextContentToolBlock(b))
  const terminalBlocks = blocks.filter(
    (b): b is Extract<ToolContentBlock, { type: 'terminal' }> => b.type === 'terminal'
  )
  const linkedSessionId = resolveAcpSubagentSessionId(tool, resolvedOutput)
  if (linkedSessionId) {
    return {
      kind: 'subagent',
      ...common,
      sessionId: linkedSessionId,
      ...(resolvedOutput !== undefined && { output: resolvedOutput })
    }
  }

  // Strictly follow ACP v1 ToolKind contracts; per-CLI rawInput conventions live in harness adapters.
  if (tool.kind === 'execute') {
    const command = rawArgs ? nonEmptyString(rawArgs.command) : undefined
    const cwd = rawArgs ? nonEmptyString(rawArgs.cwd) : undefined
    const term = terminalBlocks[0]
    const outputText = term?.output ?? extractAcpTextFromOutput(resolvedOutput)
    return {
      kind: 'shell',
      ...common,
      ...(command && { command }),
      ...(cwd && { cwd }),
      ...(term && {
        terminal: {
          id: term.terminalId,
          ...(term.output !== undefined && { output: term.output }),
          ...(term.truncated !== undefined && { truncated: term.truncated }),
          ...(term.exitCode !== undefined && { exitCode: term.exitCode }),
          ...(term.signal !== undefined && { signal: term.signal })
        }
      }),
      ...(outputText !== undefined
        ? { output: outputText }
        : resolvedOutput !== undefined && !Array.isArray(resolvedOutput)
          ? { output: resolvedOutput }
          : {})
    }
  }

  const specPath = nonEmptyString(tool.locations?.[0]?.path)
  if (tool.kind === 'edit') {
    if (nonTextBlocks.length === diffBlocks.length && diffBlocks.length === 1) {
      const only = diffBlocks[0]
      if (only.oldText == null) {
        return {
          kind: 'write',
          created: true,
          ...common,
          filePath: only.path,
          content: only.newText,
          ...(resolvedOutput !== undefined && { output: resolvedOutput })
        }
      }
      return {
        kind: 'edit',
        ...common,
        filePath: only.path,
        oldString: only.oldText,
        newString: only.newText,
        ...(only.oldStartLine !== undefined && { oldStartLine: only.oldStartLine }),
        ...(only.newStartLine !== undefined && { newStartLine: only.newStartLine }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    if (
      diffBlocks.length > 1 &&
      nonTextBlocks.length === diffBlocks.length &&
      diffBlocks.every((block) => block.path === diffBlocks[0].path)
    ) {
      return {
        kind: 'multi_edit',
        ...common,
        filePath: diffBlocks[0].path,
        edits: diffBlocks.map((block) => ({
          oldString: block.oldText ?? '',
          newString: block.newText,
          ...(block.oldStartLine !== undefined && { oldStartLine: block.oldStartLine }),
          ...(block.newStartLine !== undefined && { newStartLine: block.newStartLine })
        })),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    if (diffBlocks.length === 0 && nonTextBlocks.length === 0 && rawArgs) {
      const editPath = specPath ?? extractAcpFirstString(rawArgs, ['path', 'file_path', 'filePath'])
      const oldText = asString(rawArgs.old_string ?? rawArgs.oldText ?? rawArgs.oldString ?? rawArgs.old_text)
      const newText = asString(rawArgs.new_string ?? rawArgs.newText ?? rawArgs.newString ?? rawArgs.new_text)
      if (editPath && oldText === undefined && newText === undefined && typeof rawArgs.content === 'string') {
        return {
          kind: 'write',
          ...common,
          filePath: editPath,
          content: rawArgs.content,
          output: resolvedOutput
        }
      }
      if (editPath && (oldText !== undefined || newText !== undefined)) {
        return {
          kind: 'edit',
          ...common,
          filePath: editPath,
          ...(asBoolean(rawArgs.replace_all ?? rawArgs.replaceAll) !== undefined && {
            replaceAll: asBoolean(rawArgs.replace_all ?? rawArgs.replaceAll)
          }),
          ...(oldText !== undefined && { oldString: oldText }),
          ...(newText !== undefined && { newString: newText }),
          ...(resolvedOutput !== undefined && { output: resolvedOutput })
        }
      }
    }
  }

  const readPath = specPath ?? (rawArgs ? extractAcpFirstString(rawArgs, ['path', 'file_path', 'filePath']) : undefined)
  if (tool.kind === 'read' && readPath && blocks.every(isTextContentToolBlock)) {
    return {
      kind: 'read',
      ...common,
      filePath: readPath,
      ...(resolvedOutput !== undefined && { output: resolvedOutput })
    }
  }

  const fetchUrl = rawArgs ? nonEmptyString(rawArgs.url) : undefined
  if (tool.kind === 'fetch' && fetchUrl) {
    const prompt = rawArgs ? asString(rawArgs.prompt) : undefined
    return {
      kind: 'web_fetch',
      ...common,
      url: fetchUrl,
      ...(prompt !== undefined && { prompt }),
      ...(resolvedOutput !== undefined && { output: resolvedOutput })
    }
  }

  const writtenPaths: string[] = []
  if (tool.status !== 'failed' && tool.kind !== 'delete') {
    const seen = new Set<string>()
    const add = (value: string | undefined) => {
      const trimmed = value?.trim()
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed)
        writtenPaths.push(trimmed)
      }
    }
    for (const d of diffBlocks) add(d.path)
    if (tool.kind === 'edit' || tool.kind === 'move') {
      for (const loc of tool.locations ?? []) add(loc.path)
    }
  }

  const generic: GenericToolCall = {
    kind: 'generic',
    title: tool.title.trim() || tool.name?.trim() || 'Tool',
    ...(tool.name && { name: tool.name }),
    category: mapAcpKindToCategory(tool.kind),
    ...(tool.status && { status: tool.status }),
    ...(tool.turnEnded !== undefined && { turnEnded: tool.turnEnded }),
    ...(tool.locations?.length && {
      locations: tool.locations.map((loc) => ({ path: loc.path, ...(loc.line != null && { line: loc.line }) }))
    }),
    ...((writtenPaths.length > 0 || (tool.kind === 'delete' && diffBlocks.length > 0)) && { writtenPaths }),
    ...(blocks.length > 0 && { blocks }),
    ...(tool.rawInput !== undefined && { args: tool.rawInput }),
    ...(tool.rawOutput !== undefined
      ? { output: tool.rawOutput }
      : resolvedOutput !== undefined && blocks.length === 0
        ? { output: resolvedOutput }
        : {})
  }
  return generic
}
