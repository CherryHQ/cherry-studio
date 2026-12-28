import {
  type AcpToolCallState,
  asBoolean,
  asNumber,
  asString,
  asStringArray,
  type CanonicalToolCall,
  commonAcpToolFields,
  extractAcpAskUserQuestion,
  extractAcpFirstString,
  isPlainRecord,
  nonEmptyString,
  projectAcpSameFileDiffFallback,
  resolveAcpShellFields,
  resolveAcpSubagentSessionId,
  resolveAcpToolName
} from '@cherrystudio/agent-runtime-acp/tools'

import { ANTIGRAVITY_UUID_PATTERN, extractAntigravityJsonObject, extractSwarmAddedWorkers } from './subagent'

function extractLeadingBoardTarget(text: string | undefined, channel?: string): string | undefined {
  if (text) {
    const match = /^@(#?[a-z0-9][a-z0-9_-]*)(?=[\s,:;!?.)\]]|$)/i.exec(text.trimStart())
    if (match?.[1]) return `@${match[1]}`
  }
  return channel ? `#${channel}` : undefined
}

function extractSwarmOutputConversationId(output: unknown): string | undefined {
  const parsed = extractAntigravityJsonObject(output)
  if (!parsed) return undefined
  const rawId = nonEmptyString(parsed.conversation_id) ?? nonEmptyString(parsed.conversationId)
  return rawId && ANTIGRAVITY_UUID_PATTERN.test(rawId) ? rawId : undefined
}

function countTextLines(text: string): number {
  if (text.length === 0) return 0
  return text.replace(/\r\n/g, '\n').split('\n').length
}

function resolveExactSpanStartLine(startRaw: unknown, endRaw: unknown, oldString: string): number | undefined {
  const startLine = asNumber(startRaw)
  const endLine = asNumber(endRaw)
  if (
    startLine === undefined ||
    endLine === undefined ||
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine
  ) {
    return undefined
  }
  const expectedLines = countTextLines(oldString)
  if (expectedLines === 0 || endLine - startLine + 1 !== expectedLines) return undefined
  return startLine
}

export type AntigravityToolName =
  | 'view_file'
  | 'view_file_outline'
  | 'view_code_item'
  | 'read_file'
  | 'write_to_file'
  | 'write_file'
  | 'replace_file_content'
  | 'edit_file'
  | 'multi_replace_file_content'
  | 'run_command'
  | 'grep_search'
  | 'find_by_name'
  | 'list_dir'
  | 'search_web'
  | 'read_url_content'
  | 'invoke_subagent'
  | 'update_steps'
  | 'ask_question'
  | 'manage_task'
  | 'exit_plan_mode'
  | 'send_message'
  | 'manage_subagents'
  | 'define_subagent'
  | 'update_focus'
  | 'schedule'
  | 'run_workflow'
  | 'swarm'
  | 'post_message'
  | 'read_board'
  | 'swarm_wait'

const ANTIGRAVITY_TOOL_NAMES = new Set<string>([
  'view_file',
  'view_file_outline',
  'view_code_item',
  'read_file',
  'write_to_file',
  'write_file',
  'replace_file_content',
  'edit_file',
  'multi_replace_file_content',
  'run_command',
  'grep_search',
  'find_by_name',
  'list_dir',
  'search_web',
  'read_url_content',
  'invoke_subagent',
  'update_steps',
  'ask_question',
  'manage_task',
  'exit_plan_mode',
  'send_message',
  'manage_subagents',
  'define_subagent',
  'update_focus',
  'schedule',
  'run_workflow',
  'swarm',
  'post_message',
  'read_board',
  'swarm_wait'
] satisfies AntigravityToolName[])

export function projectAntigravityToolCall(tool: AcpToolCallState, output?: unknown): CanonicalToolCall | undefined {
  const name = resolveAcpToolName(tool)
  if (!name || !ANTIGRAVITY_TOOL_NAMES.has(name)) return undefined
  const typedName = name as AntigravityToolName
  const args = isPlainRecord(tool.rawInput) ? tool.rawInput : {}
  const resolvedOutput = output ?? tool.rawOutput ?? tool.content
  const common = commonAcpToolFields(tool)
  const filePath =
    tool.locations?.[0]?.path ??
    extractAcpFirstString(args, ['AbsolutePath', 'TargetFile', 'File', 'path', 'file_path'])

  switch (typedName) {
    case 'view_file':
    case 'view_file_outline':
    case 'view_code_item':
    case 'read_file': {
      const startLine = asNumber(args.StartLine ?? args.offset)
      const endLine = asNumber(args.EndLine)
      const limit =
        startLine !== undefined && endLine !== undefined && endLine >= startLine
          ? endLine - startLine + 1
          : asNumber(args.limit)
      return {
        kind: 'read',
        ...common,
        ...(filePath && { filePath }),
        ...(startLine !== undefined && { offset: startLine }),
        ...(limit !== undefined && { limit }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'write_to_file':
    case 'write_file':
      return {
        kind: 'write',
        ...common,
        ...(filePath && { filePath }),
        ...(asString(args.CodeContent ?? args.content) !== undefined && {
          content: asString(args.CodeContent ?? args.content)
        }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'replace_file_content':
    case 'edit_file': {
      const oldString = asString(args.TargetContent ?? args.old_string ?? args.oldString)
      const newString = asString(args.ReplacementContent ?? args.new_string ?? args.newString)
      if (oldString === undefined && newString === undefined) {
        const acpFallback = projectAcpSameFileDiffFallback(tool, common, filePath, resolvedOutput)
        if (acpFallback) return acpFallback
      }
      const replaceAll = asBoolean(args.AllowMultiple ?? args.replace_all)
      const exactStart =
        !replaceAll && oldString !== undefined
          ? resolveExactSpanStartLine(args.StartLine ?? args.startLine, args.EndLine ?? args.endLine, oldString)
          : undefined
      return {
        kind: 'edit',
        ...common,
        ...(filePath && { filePath }),
        ...(oldString !== undefined && { oldString }),
        ...(newString !== undefined && { newString }),
        ...(exactStart !== undefined && { oldStartLine: exactStart, newStartLine: exactStart }),
        ...(replaceAll !== undefined && { replaceAll }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'multi_replace_file_content': {
      const chunks = Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : []
      const parsedEntries = chunks.flatMap((chunk, index) => {
        if (!isPlainRecord(chunk)) return []
        const oldString = asString(chunk.TargetContent)
        const newString = asString(chunk.ReplacementContent)
        if (oldString === undefined || newString === undefined) return []
        const replaceAll = typeof chunk.AllowMultiple === 'boolean' ? chunk.AllowMultiple : undefined
        const exactStart = !replaceAll
          ? resolveExactSpanStartLine(chunk.StartLine ?? chunk.startLine, chunk.EndLine ?? chunk.endLine, oldString)
          : undefined
        const exactEnd = exactStart !== undefined ? asNumber(chunk.EndLine ?? chunk.endLine) : undefined
        return [{ index, oldString, newString, replaceAll, exactStart, exactEnd }]
      })
      if (parsedEntries.length === 0) {
        const acpFallback = projectAcpSameFileDiffFallback(tool, common, filePath, resolvedOutput)
        if (acpFallback) return acpFallback
      }
      const shiftedEntries = parsedEntries.filter(
        (entry): entry is typeof entry & { exactStart: number; exactEnd: number } =>
          entry.exactStart !== undefined && entry.exactEnd !== undefined && !entry.replaceAll
      )
      const newStartByIndex = new Map<number, number>()
      if (parsedEntries.length > 0 && shiftedEntries.length === parsedEntries.length) {
        const sorted = [...shiftedEntries].sort((a, b) => a.exactStart - b.exactStart)
        let nonOverlapping = true
        for (let i = 1; i < sorted.length; i++) {
          if (sorted[i - 1].exactEnd >= sorted[i].exactStart) {
            nonOverlapping = false
            break
          }
        }
        if (nonOverlapping) {
          let cumulativeDelta = 0
          for (const entry of sorted) {
            const shiftedNewStart = entry.exactStart + cumulativeDelta
            if (shiftedNewStart >= 1) {
              newStartByIndex.set(entry.index, shiftedNewStart)
            }
            cumulativeDelta += countTextLines(entry.newString) - countTextLines(entry.oldString)
          }
        }
      }
      const edits = parsedEntries.map((entry) => {
        const newStartLine = newStartByIndex.get(entry.index)
        return {
          oldString: entry.oldString,
          newString: entry.newString,
          ...(entry.exactStart !== undefined && { oldStartLine: entry.exactStart }),
          ...(newStartLine !== undefined && { newStartLine }),
          ...(entry.replaceAll !== undefined && { replaceAll: entry.replaceAll })
        }
      })
      return {
        kind: 'multi_edit',
        ...common,
        ...(filePath && { filePath }),
        edits,
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'run_command':
      return {
        kind: 'shell',
        ...common,
        ...(extractAcpFirstString(args, ['CommandLine', 'command']) && {
          command: extractAcpFirstString(args, ['CommandLine', 'command'])
        }),
        ...(extractAcpFirstString(args, ['Cwd', 'cwd']) && { cwd: extractAcpFirstString(args, ['Cwd', 'cwd']) }),
        ...resolveAcpShellFields(tool, output)
      }
    case 'grep_search':
      return {
        kind: 'grep',
        ...common,
        ...(asString(args.Query ?? args.pattern) !== undefined && { pattern: asString(args.Query ?? args.pattern) }),
        ...(extractAcpFirstString(args, ['SearchPath', 'path']) && {
          path: extractAcpFirstString(args, ['SearchPath', 'path'])
        }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'find_by_name':
      return {
        kind: 'glob',
        ...common,
        ...(asString(args.Pattern ?? args.pattern) !== undefined && {
          pattern: asString(args.Pattern ?? args.pattern)
        }),
        ...(extractAcpFirstString(args, ['SearchDirectory', 'path']) && {
          path: extractAcpFirstString(args, ['SearchDirectory', 'path'])
        }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'list_dir': {
      const dir = extractAcpFirstString(args, ['DirectoryPath', 'path'])
      return {
        kind: 'generic',
        name,
        title: tool.title || dir || name,
        category: 'search',
        ...(tool.status && { status: tool.status }),
        ...(tool.turnEnded !== undefined && { turnEnded: tool.turnEnded }),
        ...(dir && { locations: [{ path: dir }] }),
        args,
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'search_web':
      return {
        kind: 'web_search',
        ...common,
        ...(asString(args.query) !== undefined && { query: asString(args.query) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'read_url_content':
      return {
        kind: 'web_fetch',
        ...common,
        ...(asString(args.Url ?? args.url) !== undefined && { url: asString(args.Url ?? args.url) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'invoke_subagent': {
      const description = nonEmptyString(args.Role ?? args.role ?? args.TypeName ?? args.typeName)
      const prompt = asString(args.Prompt ?? args.prompt)
      const subagentType = nonEmptyString(args.TypeName ?? args.typeName ?? args.Role ?? args.role)
      const model = nonEmptyString(args.Model ?? args.model)
      const sessionId = resolveAcpSubagentSessionId(tool, resolvedOutput)
      return {
        kind: 'subagent',
        ...common,
        ...(description && { description }),
        ...(prompt !== undefined && { prompt }),
        ...(subagentType && { subagentType }),
        ...(model && { model }),
        ...(sessionId && { sessionId }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'update_steps': {
      const rawSteps = Array.isArray(args.steps) ? args.steps : []
      const todos = rawSteps.flatMap((step) => {
        if (!isPlainRecord(step) || typeof step.title !== 'string') return []
        const status: 'pending' | 'in_progress' | 'completed' =
          step.status === 'in_progress' ? 'in_progress' : step.status === 'done' ? 'completed' : 'pending'
        return [{ content: step.title, status }]
      })
      return {
        kind: 'todo_write',
        ...common,
        todos,
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'ask_question': {
      const askUser = extractAcpAskUserQuestion(tool, output)
      if (askUser) {
        return {
          kind: 'ask_user_question',
          ...common,
          questions: askUser.questions,
          ...((askUser.outputAnswers ?? askUser.answers) ? { answers: askUser.outputAnswers ?? askUser.answers } : {})
        }
      }
      return undefined
    }
    case 'manage_task': {
      const actionRaw = nonEmptyString(args.Action ?? args.action)
      const taskId = nonEmptyString(args.TaskId ?? args.taskId)
      if (actionRaw === 'status' || actionRaw === 'kill') {
        return {
          kind: 'task_control',
          action: actionRaw === 'kill' ? 'stop' : 'output',
          ...common,
          ...(taskId && { taskId }),
          ...(resolvedOutput !== undefined && { output: resolvedOutput })
        }
      }
      return {
        kind: 'generic',
        name,
        title: tool.title || name,
        category: 'other',
        ...(tool.status && { status: tool.status }),
        ...(tool.turnEnded !== undefined && { turnEnded: tool.turnEnded }),
        args,
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'exit_plan_mode': {
      const plan = asString(args.plan)
      return {
        kind: 'exit_plan_mode',
        ...common,
        ...(plan !== undefined && { plan }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'send_message': {
      const recipient = nonEmptyString(args.Recipient ?? args.recipient)
      const message = asString(args.Message ?? args.message)
      return {
        kind: 'subagent_control',
        action: 'message',
        ...common,
        ...(recipient && { targetIds: [recipient], targetLabel: recipient }),
        ...(message !== undefined && { message }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'manage_subagents': {
      const actionRaw = nonEmptyString(args.Action ?? args.action)
      const targetIds = asStringArray(args.ConversationIds ?? args.conversationIds) ?? []
      if (actionRaw === 'list') {
        return {
          kind: 'subagent_control',
          action: 'list',
          ...common,
          ...(resolvedOutput !== undefined && { output: resolvedOutput })
        }
      }
      if (actionRaw === 'kill' || actionRaw === 'kill_all') {
        return {
          kind: 'subagent_control',
          action: 'stop',
          ...common,
          ...(targetIds.length > 0 && { targetIds }),
          ...(resolvedOutput !== undefined && { output: resolvedOutput })
        }
      }
      return {
        kind: 'generic',
        name,
        title: tool.title || name,
        category: 'subagent',
        ...(tool.status && { status: tool.status }),
        ...(tool.turnEnded !== undefined && { turnEnded: tool.turnEnded }),
        args,
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'define_subagent':
      return {
        kind: 'generic',
        name,
        title: nonEmptyString(args.Name ?? args.name) || tool.title || name,
        category: 'subagent',
        ...(tool.status && { status: tool.status }),
        ...(tool.turnEnded !== undefined && { turnEnded: tool.turnEnded }),
        args,
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'update_focus':
      return {
        kind: 'generic',
        name,
        title: nonEmptyString(args.focus) || tool.title || name,
        category: 'plan',
        ...(tool.status && { status: tool.status }),
        ...(tool.turnEnded !== undefined && { turnEnded: tool.turnEnded }),
        args,
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'schedule':
      return {
        kind: 'generic',
        name,
        title: nonEmptyString(args.Prompt ?? args.prompt) || nonEmptyString(args.CronExpression) || tool.title || name,
        category: 'plan',
        ...(tool.status && { status: tool.status }),
        ...(tool.turnEnded !== undefined && { turnEnded: tool.turnEnded }),
        args,
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'run_workflow': {
      const scriptPath = nonEmptyString(args.ScriptPath ?? args.scriptPath)
      const script = asString(args.Script ?? args.script)
      const restArgs = Object.fromEntries(Object.entries(args).filter(([k]) => k !== 'Script' && k !== 'script'))
      return {
        kind: 'generic',
        name,
        title: nonEmptyString(args.Description ?? args.description) || scriptPath || tool.title || name,
        category: 'plan',
        ...(tool.status && { status: tool.status }),
        ...(tool.turnEnded !== undefined && { turnEnded: tool.turnEnded }),
        ...(scriptPath && { locations: [{ path: scriptPath }] }),
        ...(script !== undefined && { blocks: [{ type: 'code', code: script, language: 'python' }] }),
        args: restArgs,
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'swarm': {
      const action = nonEmptyString(args.action)
      if (action === 'add') {
        const workerName = nonEmptyString(args.name)
        const tasks = asStringArray(args.tasks)
        const rawN = asNumber(args.n)
        const shardCount =
          tasks && tasks.length > 1
            ? tasks.length
            : rawN !== undefined && Number.isInteger(rawN) && rawN > 1
              ? rawN
              : undefined
        const description = workerName
          ? shardCount
            ? `${workerName} (×${shardCount})`
            : workerName
          : nonEmptyString(args.title) || tool.title || name
        const prompt = asString(args.brief)
        const addedWorkers = extractSwarmAddedWorkers(resolvedOutput)
        const firstAdded = addedWorkers[0]
        const model = nonEmptyString(args.model) ?? firstAdded?.modelDisplayName ?? firstAdded?.model
        const sessionId = resolveAcpSubagentSessionId(tool, resolvedOutput) ?? firstAdded?.conversationId
        return {
          kind: 'subagent',
          ...common,
          ...(description && { description }),
          ...(prompt !== undefined && { prompt }),
          subagentType: 'swarm',
          ...(model && { model }),
          ...(sessionId && { sessionId }),
          runInBackground: true,
          ...(resolvedOutput !== undefined && { output: resolvedOutput })
        }
      }
      if (action === 'kill') {
        const targetName = nonEmptyString(args.name)
        const targetId =
          resolveAcpSubagentSessionId(tool, resolvedOutput) ?? extractSwarmOutputConversationId(resolvedOutput)
        return {
          kind: 'subagent_control',
          action: 'stop',
          ...common,
          ...(targetId && { targetIds: [targetId] }),
          ...(targetName && { targetLabel: targetName }),
          ...(resolvedOutput !== undefined && { output: resolvedOutput })
        }
      }
      if (action === 'status') {
        return {
          kind: 'subagent_control',
          action: 'list',
          ...common,
          ...(resolvedOutput !== undefined && { output: resolvedOutput })
        }
      }
      if (action === 'title') {
        const titleValue = nonEmptyString(args.title)
        return {
          kind: 'generic',
          name,
          title: titleValue || tool.title || name,
          category: 'subagent',
          ...(tool.status && { status: tool.status }),
          ...(tool.turnEnded !== undefined && { turnEnded: tool.turnEnded }),
          args: titleValue ? { title: titleValue } : args,
          ...(resolvedOutput !== undefined && { output: resolvedOutput })
        }
      }
      const swarmTitle =
        action === 'model'
          ? (() => {
              const target = nonEmptyString(args.name) ?? 'coordinator'
              const nextModel = nonEmptyString(args.model)
              return nextModel ? `${target} → ${nextModel}` : `model ${target}`
            })()
          : action === 'models'
            ? 'Swarm models'
            : action === 'channel'
              ? [nonEmptyString(args.op), nonEmptyString(args.channel)].filter(Boolean).join(' ') || 'Swarm channel'
              : nonEmptyString(args.title) || [action, nonEmptyString(args.name)].filter(Boolean).join(' ')
      return {
        kind: 'generic',
        name,
        title: swarmTitle || tool.title || name,
        category: 'subagent',
        ...(tool.status && { status: tool.status }),
        ...(tool.turnEnded !== undefined && { turnEnded: tool.turnEnded }),
        args,
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'post_message': {
      const text = asString(args.text)
      const channel = nonEmptyString(args.channel)
      const targetLabel = extractLeadingBoardTarget(text, channel)
      return {
        kind: 'subagent_control',
        action: 'message',
        ...common,
        ...(targetLabel && { targetLabel }),
        ...(text !== undefined && { message: text }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'swarm_wait': {
      const since = asNumber(args.since)
      return {
        kind: 'subagent_control',
        action: 'wait',
        ...common,
        ...(since !== undefined && { targetLabel: `#${since}` }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'read_board': {
      const since = asNumber(args.since)
      const channel = nonEmptyString(args.channel)
      const boardLabel = channel ? `#${channel}` : since !== undefined ? `#${since}` : undefined
      return {
        kind: 'subagent_control',
        action: 'list',
        ...common,
        ...(boardLabel && { title: boardLabel }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
  }
}
