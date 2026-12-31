import { describe, expect, it } from 'vitest'

import { projectToolCall } from '@renderer/components/chat/messages/tools/model/projectToolCall'
import type { CherryMessagePart } from '@shared/data/types/message'

import {
  getScheduledTaskResult,
  isScheduledTaskResultPart,
  parseScheduledTaskResult
} from '../../model/scheduledTaskResult'

const TASK_JSON = JSON.stringify({ id: 'task-1', agentId: 'agent-1', name: 'Gold price', status: 'active' }, null, 2)
const CHERRY_TOOLS_METADATA = { type: 'mcp', name: 'cron', serverName: 'cherry-tools', serverId: 'cherry-tools' }

function cronPart(overrides: Record<string, unknown> = {}): CherryMessagePart {
  return {
    type: 'dynamic-tool',
    toolCallId: 'cron-1',
    toolName: 'mcp__cherry-tools__cron',
    state: 'output-available',
    input: { action: 'add', name: 'Gold price', message: 'Check the gold price', cron: '0 21 * * *' },
    output: { content: `Job created:\n${TASK_JSON}`, metadata: CHERRY_TOOLS_METADATA },
    ...overrides
  }
}

describe('parseScheduledTaskResult', () => {
  it.each([
    ['plain text', `Job created:\n${TASK_JSON}`],
    ['an MCP text content list', { content: [{ type: 'text', text: `Job updated:\n${TASK_JSON}` }] }],
    ['a content string', { content: `Job created:\n${TASK_JSON}` }],
    ['a result followed by a note', `Job created:\n${TASK_JSON}\n\nNote: this task is not bound here.`],
    ['a pause', `Job paused:\n${TASK_JSON}`],
    ['a resume', `Job resumed:\n${TASK_JSON}`]
  ])('reads the written task from %s', (_label, output) => {
    expect(parseScheduledTaskResult(output)).toEqual({ taskId: 'task-1', name: 'Gold price' })
  })

  it.each([
    ['a job list', 'Jobs:\n[]'],
    ['a removal notice', 'Job "task-1" removed'],
    ['truncated JSON', 'Job created:\n{"id": "task-1"'],
    ['a task without an id', `Job created:\n${JSON.stringify({ name: 'Gold price' })}`]
  ])('rejects %s', (_label, output) => {
    expect(parseScheduledTaskResult(output)).toBeUndefined()
  })
})

describe('scheduled task tool results', () => {
  it('turns a completed cherry-tools cron write into a scheduled task result', () => {
    const view = projectToolCall(cronPart())

    expect(isScheduledTaskResultPart(cronPart())).toBe(true)
    expect(getScheduledTaskResult(view!)).toEqual({ taskId: 'task-1', name: 'Gold price' })
  })

  it.each(['pause', 'resume'])('shows the task card after a cron %s', (action) => {
    const part = cronPart({
      input: { action, id: 'task-1' },
      output: { content: `Job ${action}d:\n${TASK_JSON}`, metadata: CHERRY_TOOLS_METADATA }
    })

    expect(isScheduledTaskResultPart(part)).toBe(true)
    expect(getScheduledTaskResult(projectToolCall(part)!)).toEqual({ taskId: 'task-1', name: 'Gold price' })
  })

  it('keeps a write in the result lane before its deferred output has loaded', () => {
    const deferred = cronPart({
      output: { $deferredToolResult: { topicId: 'topic-1', messageId: 'message-1', toolCallId: 'cron-1' } }
    })

    expect(isScheduledTaskResultPart(deferred)).toBe(true)
  })

  it.each([
    ['a list call', cronPart({ input: { action: 'list' }, output: { content: 'Jobs:\n[]' } })],
    ['a removal', cronPart({ input: { action: 'remove', id: 'task-1' } })],
    ['a failed write', cronPart({ state: 'output-error', errorText: 'Job "x" not found' })],
    [
      'a cron tool from another MCP server',
      cronPart({
        toolName: 'mcp__ops__cron',
        output: { content: `Job created:\n${TASK_JSON}`, metadata: { ...CHERRY_TOOLS_METADATA, serverId: 'ops' } }
      })
    ]
  ])('does not treat %s as a scheduled task card', (_label, part) => {
    const view = projectToolCall(part)

    expect(isScheduledTaskResultPart(part)).toBe(false)
    expect(view && getScheduledTaskResult(view)).toBeFalsy()
  })
})
