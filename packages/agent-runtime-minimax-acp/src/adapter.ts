import {
  type AcpToolCallState,
  type CanonicalToolCall,
  commonAcpToolFields,
  isPlainRecord,
  normalizeAcpTodoItems,
  projectAcpFilePatch,
  resolveAcpToolName
} from '@cherrystudio/agent-runtime-acp/tools'
import type { AcpHarnessAdapter } from '@cherrystudio/agent-runtime-acp/v1'

import { minimaxCli } from './cli'

export { readMiniMaxSubscriptionUsage } from './accountUsage'

function projectMiniMaxToolCall(tool: AcpToolCallState, output?: unknown): CanonicalToolCall | undefined {
  const file = projectAcpFilePatch(tool, output)
  if (file) return file
  const name = resolveAcpToolName(tool)?.toLowerCase()
  if (name !== 'todowrite' && name !== 'todo_write') return undefined
  const args = isPlainRecord(tool.rawInput) ? tool.rawInput : {}
  const resolvedOutput = output ?? tool.rawOutput ?? tool.content
  return {
    kind: 'todo_write',
    ...commonAcpToolFields(tool),
    todos: normalizeAcpTodoItems(args.todos ?? args.items),
    ...(resolvedOutput !== undefined && { output: resolvedOutput })
  }
}

function minimaxModelId(model: string) {
  const slash = model.indexOf('/')
  return slash > 0
    ? 'm:' + encodeURIComponent(model.slice(0, slash)) + ':' + encodeURIComponent(model.slice(slash + 1)) + ':v:'
    : model
}

export const minimaxPreset = {
  id: minimaxCli.id,
  protocol: {
    projectToolCall: projectMiniMaxToolCall,
    bind: () => ({
      describeCommand({ name, description }) {
        // MiniMax's ACP Skill catalog prefixes its descriptions with [Skill].
        const marker = '[Skill]'
        if (description === marker || description.startsWith(`${marker} `)) {
          return { skill: true, description: description.slice(marker.length).trimStart() }
        }
        if (name === 'compact') return { argsAsMessage: true }
        return undefined
      }
    })
  } satisfies AcpHarnessAdapter,
  catalogId: minimaxModelId,
  profile: { format: 'yaml', target: 'minimax-config', path: ['defaultModel'] }
} as const
