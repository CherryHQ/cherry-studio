import { describe, expect, it } from 'vitest'

import { CanonicalToolCallSchema } from '@cherrystudio/agent-runtime/tools'
import {
  DEFER_TOOL_PAYLOAD_BYTES,
  extractCanonicalEditPayload,
  projectAgentNonTextPart,
  projectMessagePartForRenderer,
  projectMessagePartForStorageOffload,
  projectMessagePartsForRenderer
} from '@main/utils/messageOutputProjection'
import { isDeferredCanonicalEdit, isDeferredToolInput, isDeferredToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import { readCherryCallMeta } from '@shared/data/types/uiParts'

const TOPIC_ID = 'agent-session:session-payload-contract'
const MESSAGE_ID = 'msg-1'

function makeLargeLines(prefix: string, count: number): string {
  return Array.from({ length: count }, (_, i) => `${prefix} line ${i}: ${'x'.repeat(64)}`).join('\n')
}

describe('messageOutputProjection deferred input & canonical edit contract (AC1)', () => {
  it('strips duplicate edit input fields and defers oversized canonical edit text while preserving filePath and editStats', () => {
    const oldString = makeLargeLines('old', 260)
    const newString = makeLargeLines('new', 265)
    const rawPart = {
      type: 'dynamic-tool',
      state: 'output-available',
      toolName: 'Edit',
      toolCallId: 'call-edit-1',
      input: {
        file_path: '/repo/src/app.ts',
        old_string: oldString,
        new_string: newString,
        replace_all: false
      },
      output: 'Edited /repo/src/app.ts',
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'edit',
            rawName: 'Edit',
            filePath: '/repo/src/app.ts',
            oldString,
            newString
          }
        }
      }
    } as unknown as CherryMessagePart

    const historyProjected = projectMessagePartForRenderer(rawPart, TOPIC_ID, MESSAGE_ID, undefined, 'part-edit-1')
    const liveProjected = projectAgentNonTextPart(TOPIC_ID, {
      type: 'part-put',
      archiveMessageId: MESSAGE_ID,
      partId: 'part-edit-1',
      part: rawPart as Extract<CherryMessagePart, { type: 'dynamic-tool'; state: 'output-available' }>
    }).patch.part

    for (const projected of [historyProjected, liveProjected]) {
      expect(projected).toMatchObject({
        input: {
          file_path: '/repo/src/app.ts',
          replace_all: false
        }
      })
      expect((projected as { input: Record<string, unknown> }).input).not.toHaveProperty('old_string')
      expect((projected as { input: Record<string, unknown> }).input).not.toHaveProperty('new_string')

      const meta = readCherryCallMeta(projected as { callProviderMetadata?: unknown })
      expect(meta?.canonicalTool).toMatchObject({
        kind: 'edit',
        rawName: 'Edit',
        filePath: '/repo/src/app.ts',
        editStats: { additions: 265, deletions: 260 }
      })
      expect(CanonicalToolCallSchema.safeParse(meta?.canonicalTool).success).toBe(true)
      expect(meta?.canonicalTool).not.toHaveProperty('oldString')
      expect(meta?.canonicalTool).not.toHaveProperty('newString')

      expect(isDeferredCanonicalEdit(meta?.deferredEdit)).toBe(true)
      expect(meta?.deferredEdit).toMatchObject({
        $deferredToolResult: {
          topicId: TOPIC_ID,
          messageId: MESSAGE_ID,
          partId: 'part-edit-1',
          toolCallId: 'call-edit-1'
        },
        filePath: '/repo/src/app.ts',
        changeKind: 'modified',
        stats: { additions: 265, deletions: 260 }
      })
      expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThan(2048)
    }

    // Storage offload keeps full input and canonicalTool intact in SQLite.
    const forStorage = projectMessagePartForStorageOffload(rawPart, TOPIC_ID, MESSAGE_ID, undefined, 'part-edit-1')
    expect(extractCanonicalEditPayload(forStorage as { callProviderMetadata?: unknown; input?: unknown })).toEqual({
      filePath: '/repo/src/app.ts',
      changeKind: 'modified',
      hunks: [{ oldString, newString }]
    })
  })

  it('defers oversized Write and MultiEdit canonical payloads and preserves changeKind and stats', () => {
    const content = makeLargeLines('export const line =', 300)
    const writePart = {
      type: 'dynamic-tool',
      state: 'output-available',
      toolName: 'Write',
      toolCallId: 'call-write-1',
      input: { file_path: '/repo/src/newFile.ts', content },
      output: 'Wrote file',
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'write',
            rawName: 'Write',
            filePath: '/repo/src/newFile.ts',
            created: true,
            content
          }
        }
      }
    } as unknown as CherryMessagePart

    const multiEditPart = {
      type: 'dynamic-tool',
      state: 'output-available',
      toolName: 'MultiEdit',
      toolCallId: 'call-multi-1',
      input: {
        file_path: '/repo/src/multi.ts',
        edits: [
          { old_string: makeLargeLines('a', 140), new_string: makeLargeLines('b', 145) },
          { old_string: makeLargeLines('c', 120), new_string: makeLargeLines('d', 121) }
        ]
      },
      output: 'Updated',
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'multi_edit',
            rawName: 'MultiEdit',
            filePath: '/repo/src/multi.ts',
            edits: [
              { oldString: makeLargeLines('a', 140), newString: makeLargeLines('b', 145) },
              { oldString: makeLargeLines('c', 120), newString: makeLargeLines('d', 121) }
            ]
          }
        }
      }
    } as unknown as CherryMessagePart

    const projectedWrite = projectMessagePartForRenderer(writePart, TOPIC_ID, MESSAGE_ID)
    const writeMeta = readCherryCallMeta(projectedWrite as { callProviderMetadata?: unknown })
    expect(writeMeta?.canonicalTool).toMatchObject({ kind: 'write', filePath: '/repo/src/newFile.ts', created: true })
    expect(writeMeta?.canonicalTool).not.toHaveProperty('content')
    expect(writeMeta?.deferredEdit).toMatchObject({
      filePath: '/repo/src/newFile.ts',
      changeKind: 'added',
      stats: { additions: 300, deletions: 0 }
    })
    expect((projectedWrite as { input: Record<string, unknown> }).input).toEqual({ file_path: '/repo/src/newFile.ts' })

    const projectedMulti = projectMessagePartForRenderer(multiEditPart, TOPIC_ID, MESSAGE_ID)
    const multiMeta = readCherryCallMeta(projectedMulti as { callProviderMetadata?: unknown })
    expect(multiMeta?.canonicalTool).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/src/multi.ts',
      edits: [],
      editStats: { additions: 266, deletions: 260 }
    })
    expect(CanonicalToolCallSchema.safeParse(multiMeta?.canonicalTool).success).toBe(true)
    expect(multiMeta?.deferredEdit).toMatchObject({
      filePath: '/repo/src/multi.ts',
      changeKind: 'modified',
      stats: { additions: 266, deletions: 260 }
    })
  })

  it('defers oversized generic tool inputs (including live input-available) while preserving scalar summary', () => {
    const hugeScript = 'echo ' + 'a'.repeat(DEFER_TOOL_PAYLOAD_BYTES + 4096)
    const bashPart = {
      type: 'dynamic-tool',
      state: 'input-available',
      toolName: 'Bash',
      toolCallId: 'call-bash-1',
      input: {
        command: hugeScript,
        cwd: '/repo',
        description: 'Run bulk migration'
      }
    } as unknown as CherryMessagePart

    const projected = projectMessagePartForRenderer(bashPart, TOPIC_ID, MESSAGE_ID, undefined, 'part-bash-1') as {
      input: unknown
    }
    expect(isDeferredToolInput(projected.input)).toBe(true)
    if (isDeferredToolInput(projected.input)) {
      expect(projected.input.$deferredToolInput).toEqual({
        topicId: TOPIC_ID,
        messageId: MESSAGE_ID,
        partId: 'part-bash-1',
        toolCallId: 'call-bash-1'
      })
      expect(projected.input.summary).toMatchObject({
        cwd: '/repo',
        description: 'Run bulk migration'
      })
      expect(String(projected.input.summary?.command).length).toBeLessThanOrEqual(257)
      expect(projected.input.byteLength).toBeGreaterThan(DEFER_TOOL_PAYLOAD_BYTES)
    }
    expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThan(2048)
  })

  it('enforces bounded inline payload size across a synthetic multi-edit session', () => {
    const parts: CherryMessagePart[] = Array.from({ length: 20 }, (_, i) => {
      const oldString = makeLargeLines(`file-${i}-old`, 300)
      const newString = makeLargeLines(`file-${i}-new`, 305)
      return {
        type: 'dynamic-tool',
        state: 'output-available',
        toolName: 'Edit',
        toolCallId: `call-${i}`,
        input: { file_path: `/repo/file-${i}.ts`, old_string: oldString, new_string: newString },
        output: 'y'.repeat(DEFER_TOOL_PAYLOAD_BYTES + 2048),
        callProviderMetadata: {
          cherry: {
            canonicalTool: {
              kind: 'edit',
              rawName: 'Edit',
              filePath: `/repo/file-${i}.ts`,
              oldString,
              newString
            }
          }
        }
      } as unknown as CherryMessagePart
    })

    const rawBytes = Buffer.byteLength(JSON.stringify(parts))
    const projected = projectMessagePartsForRenderer(parts, TOPIC_ID, MESSAGE_ID)
    const projectedBytes = Buffer.byteLength(JSON.stringify(projected))

    expect(rawBytes).toBeGreaterThan(1024 * 1024)
    expect(projectedBytes).toBeLessThan(32 * 1024)
    for (const part of projected) {
      expect(isDeferredToolOutput((part as { output: unknown }).output)).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThan(2048)
    }
  })
})
