import { createInstance } from 'i18next'
import { describe, expect, it } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import { readCachedCherryCallMeta, readCachedCherryMeta } from '../cherryMetaCache'
import { normalizeToolOutput } from '../normalizeToolOutput'
import { getCanonicalCoreDisplayToolName, projectToolCall } from '../projectToolCall'
import { MAX_PARTIAL_JSON_LENGTH, parsePartialToolInput, truncateToolText } from '../textBudget'
import { getToolCallErrorText, isToolCallError, settleToolCallView, toolDisplayTitle } from '../toolCallView'

function makeToolPart(overrides: Record<string, unknown>): CherryMessagePart {
  return {
    type: 'dynamic-tool',
    toolName: 'Read',
    toolCallId: 'call-1',
    state: 'output-available',
    input: { file_path: '/tmp/a.ts' },
    output: { content: [{ type: 'text', text: 'ok' }] },
    ...overrides
  } as unknown as CherryMessagePart
}

describe('projectToolCall', () => {
  it('localizes built-in MCP calls without relabeling external tools with the same name', async () => {
    const i18n = createInstance()
    await i18n.init({
      lng: 'zh-CN',
      keySeparator: false,
      resources: { 'zh-CN': { translation: { 'agent.tools.builtin.kb_list.label': '浏览知识库' } } }
    })
    const call = (serverId: string) =>
      projectToolCall(
        makeToolPart({
          toolName: 'mcp__' + serverId + '__kb_list',
          callProviderMetadata: {
            cherry: { tool: { type: 'mcp', serverId, name: 'kb_list', title: 'Browse library' } }
          }
        })
      )!.identity
    const builtin = call('cherry_tools')
    expect(toolDisplayTitle(builtin, i18n.t)).toBe('浏览知识库')
    expect(builtin.mcp?.toolName).toBe('kb_list')
    expect(toolDisplayTitle(call('external'), i18n.t)).toBe('Browse library')
  })

  it('returns null for non-tool parts or missing toolCallId without fallbackId', () => {
    expect(projectToolCall({ type: 'text', text: 'hi' })).toBeNull()
    expect(projectToolCall(makeToolPart({ toolCallId: '' }))).toBeNull()
    expect(projectToolCall(makeToolPart({ toolCallId: '' }), 'fallback-1')?.id).toBe('fallback-1')
  })

  it('caches projections by part identity and fallbackId when toolCallId is missing', () => {
    const part = makeToolPart({ toolCallId: '' })
    const first = projectToolCall(part, 'p1')
    const second = projectToolCall(part, 'p1')
    expect(first).toBe(second)
    expect(projectToolCall(part, 'p2')).not.toBe(first)
  })

  it('distinguishes Pi executions that reuse a tool call ID across tasks', () => {
    const execution = (toolTaskId: string) =>
      projectToolCall(makeToolPart({ toolCallId: 'bash', callProviderMetadata: { pi: { toolTaskId } } }))!.identity
    expect(execution('first')).toMatchObject({ toolCallId: 'bash', toolTaskId: 'first' })
    expect(execution('second')).toMatchObject({ toolCallId: 'bash', toolTaskId: 'second' })
  })

  it('keeps wireName separate from canonical displayName and preserves parentToolCallId + mcp identity', () => {
    const part = makeToolPart({
      type: 'tool-mcp__github__search_code',
      toolCallId: 'call-canon',
      callProviderMetadata: {
        cherry: {
          parentToolCallId: 'parent-subagent-1',
          canonicalTool: {
            kind: 'grep',
            title: 'Search code',
            pattern: 'ToolCallView',
            status: 'completed'
          }
        }
      }
    })

    const view = projectToolCall(part)!
    expect(view.identity.wireName).toBe('mcp__github__search_code')
    expect(view.identity.displayName).toBe('Grep')
    expect(view.identity.parentToolCallId).toBe('parent-subagent-1')
    expect(view.identity.mcp).toBeUndefined()
  })

  it('maps all 7 ToolExecutionState phases deterministically', () => {
    expect(projectToolCall(makeToolPart({ state: 'input-streaming', input: '{"file_path": "/a' }))?.execution).toEqual({
      phase: 'streaming-input',
      partialInput: '{"file_path": "/a'
    })

    expect(projectToolCall(makeToolPart({ state: 'input-available', output: undefined }))?.execution.phase).toBe(
      'running'
    )

    expect(projectToolCall(makeToolPart({ state: 'output-available', preliminary: true }))?.execution.phase).toBe(
      'running'
    )

    expect(
      projectToolCall(
        makeToolPart({
          state: 'approval-requested',
          approval: { id: 'appr-1' }
        })
      )?.execution
    ).toMatchObject({ phase: 'awaiting-approval', approvalId: 'appr-1' })

    expect(
      projectToolCall(
        makeToolPart({
          state: 'approval-responded',
          approval: { id: 'appr-1', approved: true }
        })
      )?.execution.phase
    ).toBe('running')

    expect(projectToolCall(makeToolPart({ state: 'output-available' }))?.execution.phase).toBe('done')

    const deniedOutputDenied = projectToolCall(
      makeToolPart({
        state: 'output-denied',
        approval: { id: 'appr-1', approved: false, reason: 'User rejected' }
      })
    )!
    expect(deniedOutputDenied.execution).toMatchObject({ phase: 'denied', reason: 'User rejected' })

    expect(
      projectToolCall(
        makeToolPart({
          state: 'approval-responded',
          approval: { id: 'appr-1', approved: false, reason: 'No thanks' }
        })
      )?.execution
    ).toMatchObject({ phase: 'denied', reason: 'No thanks' })

    expect(
      projectToolCall(
        makeToolPart({
          state: 'cancelled',
          approval: { id: 'appr-1', approved: false, reason: 'Blocked' }
        })
      )?.execution
    ).toMatchObject({ phase: 'denied', reason: 'Blocked' })

    expect(projectToolCall(makeToolPart({ state: 'cancelled', output: undefined }))?.execution.phase).toBe('aborted')
  })

  it('keeps a settled local MCP decision distinct from an unfinished tool execution', () => {
    const decision = (approved: boolean) =>
      settleToolCallView(
        projectToolCall(
          makeToolPart({
            toolName: 'mcp__app__redaction_update',
            input: { retentionDays: 7 },
            output: undefined,
            state: 'approval-responded',
            callProviderMetadata: { cherry: { transport: 'local-mcp-approval' } },
            approval: { id: 'change', approved }
          })
        )!
      )
    expect(decision(true).execution).toMatchObject({ phase: 'done', output: { raw: { approved: true } } })
    expect(decision(false).execution.phase).toBe('denied')
  })

  it('detects errors from output-error, inline isError envelopes, and canonical failed status', () => {
    const sdkError = projectToolCall(
      makeToolPart({
        state: 'output-error',
        errorText: 'Permission denied',
        output: undefined
      })
    )!
    expect(sdkError.execution.phase).toBe('error')
    expect(getToolCallErrorText(sdkError)).toBe('Permission denied')
    expect(isToolCallError(sdkError)).toBe(true)

    const mcpEnvelopeError = projectToolCall(
      makeToolPart({
        state: 'output-available',
        output: { isError: true, content: [{ type: 'text', text: 'File not found' }] }
      })
    )!
    expect(mcpEnvelopeError.execution.phase).toBe('error')
    expect(getToolCallErrorText(mcpEnvelopeError)).toBe('File not found')

    const canonicalFailed = projectToolCall(
      makeToolPart({
        state: 'output-available',
        output: 'Non-zero exit status',
        callProviderMetadata: {
          cherry: {
            canonicalTool: {
              kind: 'edit',
              title: 'Edit file',
              filePath: '/tmp/a.ts',
              status: 'failed'
            }
          }
        }
      })
    )!
    expect(canonicalFailed.execution.phase).toBe('error')
    expect(getToolCallErrorText(canonicalFailed)).toBe('Non-zero exit status')
  })

  it('settles streaming-input and active running calls into aborted while preserving awaiting-approval', () => {
    const streaming = projectToolCall(makeToolPart({ state: 'input-streaming', input: '{}' }))!
    const awaiting = projectToolCall(makeToolPart({ state: 'approval-requested', approval: { id: 'a1' } }))!
    const done = projectToolCall(makeToolPart({ state: 'output-available' }))!

    expect(settleToolCallView(streaming).execution.phase).toBe('aborted')
    expect(settleToolCallView(awaiting).execution.phase).toBe('awaiting-approval')
    expect(settleToolCallView(done)).toBe(done)
  })

  it('maps canonical task_control actions via shared getCanonicalCoreDisplayToolName', () => {
    expect(
      getCanonicalCoreDisplayToolName({
        kind: 'task_control',
        action: 'create',
        subject: 'Investigate'
      } as never)
    ).toBe('TaskCreate')
    expect(
      getCanonicalCoreDisplayToolName({
        kind: 'task_control',
        action: 'stop',
        taskId: 't1'
      } as never)
    ).toBe('TaskStop')
  })

  it('classifies dynamic image tools as builtin and Pi builtin metadata as provider', () => {
    const imageView = projectToolCall(
      makeToolPart({
        toolCallId: 'image-call',
        toolName: 'generate_image',
        input: { prompt: 'a cat' },
        output: [{ id: 'file-1', name: 'cat.png' }]
      })
    )
    expect(imageView?.identity.toolType).toBe('builtin')

    const piView = projectToolCall(
      makeToolPart({
        toolCallId: 'pi-read',
        toolName: 'read',
        input: { path: '/workspace/file.md' },
        output: 'content',
        callProviderMetadata: {
          cherry: { transport: 'pi-agent', tool: { type: 'builtin', name: 'read' } }
        }
      })
    )
    expect(piView?.identity.toolType).toBe('provider')
  })
})

describe('normalizeToolOutput & textBudget', () => {
  it('normalizes deferred outputs, Pi arrays, and MCP image/resource links', () => {
    const deferredRef = {
      $deferredToolResult: { topicId: 't1', messageId: 'm1', toolCallId: 'c1' },
      excerpt: { head: 'a', tail: 'b' }
    }
    expect(normalizeToolOutput({ rawOutput: deferredRef })).toEqual({ storage: 'deferred', ref: deferredRef })

    const piArray = [
      { type: 'text', text: 'Scan QR' },
      { type: 'image', data: 'QUJD', mimeType: 'image/png' }
    ]
    const piNormalized = normalizeToolOutput({
      rawOutput: undefined,
      piResult: piArray,
      isPiTransport: true
    })
    expect(piNormalized).toMatchObject({
      storage: 'inline',
      text: 'Scan QR',
      isError: false
    })
  })

  it('memoizes readCachedCherryMeta and readCachedCherryCallMeta per cherry object identity', () => {
    const textPart = {
      type: 'text' as const,
      text: 'hi',
      providerMetadata: { cherry: { references: [{ a: 1 }] } }
    }
    const firstMeta = readCachedCherryMeta(textPart)
    expect(firstMeta).toBeDefined()
    expect(readCachedCherryMeta({ ...textPart })).toBe(firstMeta)

    const toolPart = {
      callProviderMetadata: { cherry: { transport: 'acp', toolName: 'Read' } }
    }
    const firstCallMeta = readCachedCherryCallMeta(toolPart)
    expect(firstCallMeta).toEqual({ transport: 'acp', toolName: 'Read' })
    expect(readCachedCherryCallMeta({ ...toolPart })).toBe(firstCallMeta)

    const invalidCallPart = { callProviderMetadata: { cherry: { tool: { type: 'invalid' } } } }
    expect(readCachedCherryCallMeta(invalidCallPart)).toBeUndefined()
    expect(readCachedCherryCallMeta(invalidCallPart)).toBeUndefined()
  })

  it('shares a single cached ToolCallView across different fallbackIds when toolCallId is present', () => {
    const part = {
      type: 'dynamic-tool',
      toolName: 'mcp__docs__search',
      toolCallId: 'call-shared-1',
      state: 'output-available',
      input: { query: 'test' },
      output: { content: [{ type: 'text', text: 'result' }] }
    } as unknown as CherryMessagePart

    const first = projectToolCall(part, '__canonical_name__')
    const second = projectToolCall(part, 'part-1')
    expect(first).not.toBeNull()
    expect(first).toBe(second)
    expect(first?.id).toBe('call-shared-1')
  })

  it('settleToolCallView preserves awaiting-approval and ACP turnEnded calls while aborting unresolved active calls', () => {
    const pendingApproval = projectToolCall({
      type: 'dynamic-tool',
      toolName: 'AskUserQuestion',
      toolCallId: 'call-bg-ask',
      state: 'approval-requested',
      input: { questions: [{ question: 'Continue?', header: 'H', options: [{ label: 'Yes' }], multiSelect: false }] },
      approval: { id: 'appr-bg' }
    } as unknown as CherryMessagePart)!
    expect(settleToolCallView(pendingApproval)).toBe(pendingApproval)

    const turnEndedAcp = projectToolCall({
      type: 'dynamic-tool',
      toolName: 'Shell',
      toolCallId: 'call-acp-ended',
      state: 'input-available',
      input: { command: 'ls' },
      callProviderMetadata: {
        cherry: {
          canonicalTool: { kind: 'shell', title: 'Shell', command: 'ls', turnEnded: true }
        }
      }
    } as unknown as CherryMessagePart)!
    expect(settleToolCallView(turnEndedAcp)).toBe(turnEndedAcp)

    const runningCall = projectToolCall({
      type: 'dynamic-tool',
      toolName: 'Bash',
      toolCallId: 'call-active',
      state: 'input-available',
      input: { command: 'pwd' }
    } as unknown as CherryMessagePart)!
    expect(settleToolCallView(runningCall).execution.phase).toBe('aborted')
  })

  it('parses valid partial JSON and enforces MAX_PARTIAL_JSON_LENGTH & DEFAULT_TOOL_TEXT_BUDGET', () => {
    expect(parsePartialToolInput('{"command": "pnpm')).toEqual({ command: 'pnpm' })
    expect(parsePartialToolInput('x'.repeat(MAX_PARTIAL_JSON_LENGTH + 1))).toBeUndefined()
    expect(truncateToolText('abcdef', 3)).toEqual({ text: 'abc', truncated: true, originalLength: 6 })
    expect(truncateToolText('abc', 10)).toEqual({ text: 'abc', truncated: false, originalLength: 3 })
  })
})

describe('plan result failures', () => {
  describe.each(['TaskUpdate', 'UpdateAlias'])('%s', (toolName) => {
    it.each([
      { success: false, taskId: '1', updatedFields: [], error: 'Task unavailable' },
      { success: false, content: 'Task unavailable' },
      { success: false, content: [{ type: 'text', text: 'Task unavailable' }] },
      { success: false, content: undefined, error: 'Task unavailable' },
      { success: false, metadata: { type: 'provider' }, error: 'Task unavailable' }
    ])('recognizes unsuccessful results %j', (output) => {
      const part = makeToolPart({
        toolName,
        output,
        ...(toolName === 'UpdateAlias' && {
          callProviderMetadata: { cherry: { canonicalTool: { kind: 'task_control', action: 'update' } } }
        })
      })
      expect(projectToolCall(part)?.execution).toMatchObject({ phase: 'error', errorText: 'Task unavailable' })
    })
  })
  it('prefers a successful TaskUpdate result over stale canonical output', () => {
    const part = makeToolPart({
      toolName: 'TaskUpdate',
      output: { success: true, metadata: { type: 'provider' } },
      callProviderMetadata: {
        cherry: { canonicalTool: { kind: 'task_control', action: 'update', output: { success: false } } }
      }
    })
    expect(projectToolCall(part)?.execution.phase).toBe('done')
  })
  it.each([
    { isError: true, content: 'Cannot save' },
    { isError: true, content: undefined, error: 'Cannot save' }
  ])('preserves explicit TodoWrite errors when unwrapping $content', (output) => {
    expect(projectToolCall(makeToolPart({ toolName: 'TodoWrite', output }))?.execution).toMatchObject({
      phase: 'error',
      errorText: 'Cannot save'
    })
  })
  it('keeps deferred failures expandable', () => {
    const output = { $deferredToolResult: { topicId: 't', messageId: 'm', toolCallId: 'call-1' } }
    const part = makeToolPart({
      toolName: 'TodoWrite',
      output,
      callProviderMetadata: { cherry: { canonicalTool: { kind: 'todo_write', todos: [], status: 'failed' } } }
    })
    expect(projectToolCall(part)?.execution).toMatchObject({
      phase: 'error',
      output: { storage: 'deferred', ref: output }
    })
  })
  it.each([
    ['Read', { success: false }],
    ['Read', { success: false, content: 'Not found' }],
    ['TaskUpdate', { success: true, content: 'Updated task #1' }],
    ['TaskUpdate', { success: true, status: 'failed' }],
    ['TodoWrite', { error: 'note' }],
    ['TaskList', 'failed']
  ])('keeps normal %s results successful', (toolName, output) => {
    expect(projectToolCall(makeToolPart({ toolName, output }))?.execution.phase).toBe('done')
  })
})
