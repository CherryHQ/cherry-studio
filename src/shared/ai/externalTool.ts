import * as z from 'zod'

import type { ToolTerminalDelta } from '@shared/ai/messageProjection'
import type { CherryMessagePart } from '@shared/data/types/message'

export const ExternalToolLocationSchema = z.object({
  path: z.string(),
  line: z.number().nullish()
})
export type ExternalToolLocation = z.infer<typeof ExternalToolLocationSchema>

export const ExternalToolTerminalDetailSchema = z.object({
  truncated: z.boolean(),
  exitCode: z.number().optional(),
  signal: z.string().optional()
})
export type ExternalToolTerminalDetail = z.infer<typeof ExternalToolTerminalDetailSchema>

export const ExternalToolPresentationSchema = z.object({
  turnEnded: z.boolean().optional(),
  title: z.string(),
  name: z.string().optional(),
  kind: z.string().optional(),
  status: z.enum(['pending', 'in_progress', 'completed', 'failed']).optional(),
  locations: z.array(ExternalToolLocationSchema).optional(),
  content: z.array(z.unknown()).optional(),
  rawInput: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
  resultField: z.enum(['content', 'rawOutput']).optional(),
  diffPaths: z.array(z.string()).optional(),
  terminals: z.record(z.string(), z.string()).optional(),
  terminalDetails: z.record(z.string(), ExternalToolTerminalDetailSchema).optional()
})
export type ExternalToolPresentation = z.infer<typeof ExternalToolPresentationSchema>

/** @deprecated Read-only legacy schema alias of `ExternalToolPresentationSchema`. */
export const LocalAcpToolSchema = ExternalToolPresentationSchema
/** @deprecated Read-only legacy type alias of `ExternalToolPresentation`. */
export type LocalAcpTool = ExternalToolPresentation

const EXTERNAL_TOOL_INPUT_KEYS = ['externalTool', 'localAcpTool'] as const
type ExternalToolInputKey = (typeof EXTERNAL_TOOL_INPUT_KEYS)[number]

const RAW_INPUT_PATH_KEYS = ['path', 'Path', 'file_path', 'filePath', 'TargetFile', 'target_file'] as const
const RAW_INPUT_COMMAND_KEYS = ['CommandLine', 'command', 'cmd'] as const
const ASK_USER_QUESTION_NAMES = new Set(['askuserquestion', 'askuser', 'askquestion', 'question'])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function findExternalToolPayload(input: unknown): { key: ExternalToolInputKey; raw: unknown } | undefined {
  if (!isPlainRecord(input)) return undefined
  for (const key of EXTERNAL_TOOL_INPUT_KEYS) {
    if (key in input && input[key] !== undefined) return { key, raw: input[key] }
  }
  return undefined
}

export function extractExternalToolRawInputCommand(rawInput: unknown): { key: string; command: string } | undefined {
  if (!isPlainRecord(rawInput)) return undefined
  for (const key of RAW_INPUT_COMMAND_KEYS) {
    const command = rawInput[key]
    if (typeof command === 'string' && command.trim()) return { key, command }
  }
  return undefined
}

export function extractExternalToolRawInputPaths(
  rawInput: unknown,
  options?: { preserveWhitespace?: boolean }
): string[] {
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

export function readExternalTool(name: string | undefined, input: unknown): ExternalToolPresentation | undefined {
  if (!isPlainRecord(input)) return undefined
  const payload = findExternalToolPayload(input)
  if (payload) {
    const parsed = ExternalToolPresentationSchema.safeParse(payload.raw)
    if (parsed.success) return parsed.data
  }
  // Legacy ACP host-delegated tools saved without an embedded presentation envelope.
  if (name === 'ACP: Terminal' && 'command' in input && typeof input.command === 'string') {
    const { command, args, cwd, env } = input
    return {
      title: name.slice(5),
      kind: 'execute',
      rawInput: {
        command,
        args,
        cwd,
        env: Array.isArray(env)
          ? env.flatMap((entry) => (isPlainRecord(entry) && typeof entry.name === 'string' ? [entry.name] : []))
          : undefined
      }
    }
  }
  if (name === 'ACP: Write' && 'path' in input && typeof input.path === 'string' && 'content' in input) {
    return {
      title: name.slice(5),
      kind: 'edit',
      locations: [{ path: input.path }],
      rawInput: { content: input.content }
    }
  }
  return undefined
}

export function hasExternalToolInput(toolName: string | undefined, input: unknown): boolean {
  if (findExternalToolPayload(input) !== undefined) return true
  if (typeof toolName === 'string' && toolName.startsWith('ACP: ')) return true
  return false
}

export function getExternalToolDisplayTitle(toolName: string, input: unknown): string | undefined {
  const payload = findExternalToolPayload(input)
  if (payload) {
    const parsed = ExternalToolPresentationSchema.pick({ title: true }).safeParse(payload.raw)
    const title = parsed.data?.title.trim()
    if (title) return title
  }
  if (toolName.startsWith('ACP: ')) {
    const legacyTitle = toolName.slice(5).trim()
    return legacyTitle || undefined
  }
  return undefined
}

export function patchExternalToolTerminalDelta(
  part: CherryMessagePart,
  delta: ToolTerminalDelta
): CherryMessagePart | undefined {
  if (part.type !== 'dynamic-tool' || part.toolCallId !== delta.toolCallId) return undefined
  const input = part.input
  if (!isPlainRecord(input)) return undefined
  const payload = findExternalToolPayload(input)
  if (!payload || !isPlainRecord(payload.raw)) return undefined
  const tool = payload.raw
  if (!isPlainRecord(tool.terminals) || !isPlainRecord(tool.terminalDetails)) return undefined
  const old = tool.terminals[delta.terminalId]
  const details = tool.terminalDetails[delta.terminalId]
  if (
    typeof old !== 'string' ||
    !isPlainRecord(details) ||
    !Number.isSafeInteger(delta.drop) ||
    delta.drop < 0 ||
    delta.drop > old.length
  ) {
    return undefined
  }
  return {
    ...part,
    input: {
      ...input,
      [payload.key]: {
        ...tool,
        terminals: { ...tool.terminals, [delta.terminalId]: old.slice(delta.drop) + delta.append },
        terminalDetails: { ...tool.terminalDetails, [delta.terminalId]: { ...details, truncated: delta.truncated } }
      }
    }
  }
}

export const ExternalAskUserQuestionOptionSchema = z.object({
  id: z.string().optional(),
  label: z.string(),
  description: z.string().optional(),
  preview: z.string().optional()
})
export type ExternalAskUserQuestionOption = z.infer<typeof ExternalAskUserQuestionOptionSchema>

export const ExternalAskUserQuestionItemSchema = z.object({
  id: z.string().optional(),
  question: z.string(),
  header: z.string(),
  options: z.array(ExternalAskUserQuestionOptionSchema),
  multiSelect: z.boolean()
})
export type ExternalAskUserQuestionItem = z.infer<typeof ExternalAskUserQuestionItemSchema>

export const ExternalAskUserQuestionInputSchema = z.object({
  questions: z.array(ExternalAskUserQuestionItemSchema),
  answers: z.record(z.string(), z.string()).optional()
})
export type ExternalAskUserQuestionInput = z.infer<typeof ExternalAskUserQuestionInputSchema>

export function isAskUserQuestionExternalToolName(name: string | undefined): boolean {
  if (!name) return false
  const stripped = name
    .trim()
    .replace(/^acp:\s*/i, '')
    .replace(/^builtin_/, '')
    .replace(/^mcp__[^_]+__/, '')
  const normalized = stripped.replace(/[\s_-]+/g, '').toLowerCase()
  return ASK_USER_QUESTION_NAMES.has(normalized)
}

function normalizeAskUserOption(raw: unknown): ExternalAskUserQuestionOption | undefined {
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
  return {
    ...(id ? { id } : {}),
    label,
    ...(description ? { description } : {}),
    ...(preview ? { preview } : {})
  }
}

function normalizeAskUserQuestion(
  raw: unknown
): { item: ExternalAskUserQuestionItem; hasOptionsArray: boolean } | undefined {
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

function answerKeyForQuestion(rawKey: string, questions: readonly ExternalAskUserQuestionItem[]): string {
  const trimmed = rawKey.trim()
  const matched = questions.find((q) => q.id === trimmed || q.question === trimmed || q.header === trimmed)
  return matched ? (matched.id ?? matched.question) : rawKey
}

function normalizeAnswerRecord(
  raw: Record<string, unknown>,
  questions: readonly ExternalAskUserQuestionItem[]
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
  questions: readonly ExternalAskUserQuestionItem[]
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
  questions: readonly ExternalAskUserQuestionItem[],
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

export function extractExternalToolAskUserQuestion(
  tool: Pick<ExternalToolPresentation, 'name' | 'title' | 'rawInput' | 'rawOutput' | 'content' | 'status'>,
  output?: unknown
): { input: ExternalAskUserQuestionInput; output?: ExternalAskUserQuestionInput } | undefined {
  if (
    !isPlainRecord(tool.rawInput) ||
    !Array.isArray(tool.rawInput.questions) ||
    tool.rawInput.questions.length === 0
  ) {
    return undefined
  }
  const hasName = isAskUserQuestionExternalToolName(tool.name) || isAskUserQuestionExternalToolName(tool.title)
  const questions: ExternalAskUserQuestionItem[] = []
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
  const input: ExternalAskUserQuestionInput = {
    questions,
    ...(inputAnswers ? { answers: inputAnswers } : {})
  }

  if (tool.status === 'failed') {
    return { input }
  }

  const allowPlainSingleText = tool.status === 'completed'
  const mergedAnswers: Record<string, string> = { ...inputAnswers }
  for (const candidate of [tool.content, tool.rawOutput, output]) {
    const found = collectAnswersFromValue(candidate, questions, allowPlainSingleText)
    if (found) Object.assign(mergedAnswers, found)
  }

  return Object.keys(mergedAnswers).length > 0 ? { input, output: { ...input, answers: mergedAnswers } } : { input }
}
