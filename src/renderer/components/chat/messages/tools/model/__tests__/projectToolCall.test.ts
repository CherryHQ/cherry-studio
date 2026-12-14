import { describe, expect, it } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import { normalizeToolOutput } from '../normalizeToolOutput'
import { getCanonicalCoreDisplayToolName, projectToolCall } from '../projectToolCall'
import { MAX_PARTIAL_JSON_LENGTH, parsePartialToolInput, truncateToolText } from '../textBudget'
import { getToolCallErrorText, isToolCallError, settleToolCallView } from '../toolCallView'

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
  it('returns null for non-tool parts or missing toolCallId without fallbackId', () => {
    expect(projectToolCall({ type: 'text', text: 'hi' })).toBeNull()
    expect(projectToolCall(makeToolPart({ toolCallId: '' }))).toBeNull()
    expect(projectToolCall(makeToolPart({ toolCallId: '' }), 'fallback-1')?.id).toBe('fallback-1')
  })

  it('caches projections by part identity and fallbackId in WeakMap', () => {
    const part = makeToolPart({ toolCallId: 'call-cache' })
    const first = projectToolCall(part, 'p1')
    const second = projectToolCall(part, 'p1')
    expect(first).toBe(second)
    expect(projectToolCall(part, 'p2')).not.toBe(first)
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

  it('settles streaming-input, running, and awaiting-approval calls into aborted state without spinning', () => {
    const streaming = projectToolCall(makeToolPart({ state: 'input-streaming', input: '{}' }))!
    const awaiting = projectToolCall(makeToolPart({ state: 'approval-requested', approval: { id: 'a1' } }))!
    const done = projectToolCall(makeToolPart({ state: 'output-available' }))!

    expect(settleToolCallView(streaming).execution.phase).toBe('aborted')
    expect(settleToolCallView(awaiting).execution.phase).toBe('aborted')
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
      isError: false,
      blocks: [
        { kind: 'text', text: 'Scan QR' },
        { kind: 'image', url: 'data:image/png;base64,QUJD', mimeType: 'image/png' }
      ]
    })
  })

  it('parses valid partial JSON and enforces MAX_PARTIAL_JSON_LENGTH & DEFAULT_TOOL_TEXT_BUDGET', () => {
    expect(parsePartialToolInput('{"command": "pnpm')).toEqual({ command: 'pnpm' })
    expect(parsePartialToolInput('x'.repeat(MAX_PARTIAL_JSON_LENGTH + 1))).toBeUndefined()
    expect(truncateToolText('abcdef', 3)).toEqual({ text: 'abc', truncated: true, originalLength: 6 })
    expect(truncateToolText('abc', 10)).toEqual({ text: 'abc', truncated: false, originalLength: 3 })
  })
})
