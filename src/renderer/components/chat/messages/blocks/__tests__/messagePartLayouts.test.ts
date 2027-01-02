import { describe, expect, it } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import {
  classifyMessagePart,
  findOpenTextTailIndex,
  getPartHistoryKind,
  type MessagePartLayoutItem,
  type PartEntry,
  projectCompletedMessageParts,
  projectLiveMessageParts,
  projectResultsOnly
} from '../messagePartLayouts'

function entries(parts: readonly Record<string, unknown>[]): PartEntry[] {
  return parts.map((part, index) => ({ part: part as CherryMessagePart, index }))
}

function indexes(items: readonly PartEntry[]): number[] {
  return items.map((entry) => entry.index)
}

function historyEntries(items: readonly MessagePartLayoutItem[]): PartEntry[] {
  return items.flatMap((item) => (item.kind === 'process' ? item.entries : []))
}

function inlineEntries(items: readonly MessagePartLayoutItem[]): PartEntry[] {
  return items.flatMap((item) => (item.kind === 'part' ? [item.entry] : []))
}

function generateImagePart(toolName: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'dynamic-tool',
    toolCallId: 'generate-image',
    toolName,
    state: 'output-available',
    ...overrides
  }
}

const generatedImagePart = generateImagePart('generate_image', { output: [{ id: 'file-1', name: 'sunset.png' }] })

function entriesWithSpecialParts(): PartEntry[] {
  return entries([
    { type: 'text', text: 'First update' },
    { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
    { type: 'data-code', data: { content: 'answer()', language: 'ts' } },
    { type: 'data-compact', data: { content: 'Summary' } },
    { type: 'data-translation', data: { content: 'Translation' } },
    { type: 'data-conversation-reset', data: {} },
    { type: 'data-compaction-anchor', data: { phase: 'in-loop' } },
    { type: 'reasoning', text: 'Checking', state: 'done' },
    { type: 'dynamic-tool', toolCallId: 'edit', toolName: 'Edit', state: 'output-available' },
    { type: 'dynamic-tool', toolCallId: 'ask', toolName: 'AskUserQuestion', state: 'output-available' },
    generatedImagePart,
    {
      type: 'dynamic-tool',
      toolCallId: 'channel-auth',
      toolName: 'mcp__cherry-tools__config',
      state: 'output-available',
      input: { action: 'add_channel', type: 'wechat', auth_mode: 'qr' },
      output: {
        content: [
          { type: 'text', text: 'Scan this QR code' },
          { type: 'image', data: 'BASE64', mimeType: 'image/png' }
        ],
        metadata: { type: 'mcp', serverId: 'cherry-tools', serverName: 'cherry-tools' }
      }
    },
    { type: 'file', mediaType: 'image/png', url: 'file:///result.png' },
    { type: 'data-video', data: { filePath: '/tmp/result.mp4' } },
    { type: 'data-error', data: { message: 'Error' } },
    {
      type: 'dynamic-tool',
      toolCallId: 'report',
      toolName: 'mcp__cherry__report_artifacts',
      state: 'output-available'
    },
    { type: 'text', text: 'Final answer' }
  ])
}

function nonTextIndexes(items: readonly PartEntry[]): number[] {
  return items.filter((entry) => entry.part.type !== 'text').map((entry) => entry.index)
}

describe('inline result introductions', () => {
  const options = { keepIntermediateAssistantText: false }

  it('keeps consecutive introductions with the image result between two process groups', () => {
    const parts = entries([
      { type: 'reasoning', text: 'Preparing', state: 'done' },
      { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
      { type: 'text', text: 'I made an image.' },
      { type: 'step-start' },
      { type: 'reasoning', text: ' ', state: 'done' },
      { type: 'text', text: 'Here is the preview:' },
      { type: 'text', text: '...' },
      generatedImagePart,
      { type: 'reasoning', text: 'Checking the result', state: 'done' },
      { type: 'text', text: 'Done.' }
    ])
    parts[2].partId = 'image-intro'
    const expected: MessagePartLayoutItem[] = [
      { kind: 'process', key: 0, entries: [parts[0], parts[1]] },
      { kind: 'part', key: 'image-intro', entry: parts[2] },
      { kind: 'part', key: 5, entry: parts[5] },
      { kind: 'part', key: 7, entry: parts[7] },
      { kind: 'process', key: 8, entries: [parts[8]] },
      { kind: 'part', key: 9, entry: parts[9] }
    ]

    expect(projectLiveMessageParts(parts, options)).toEqual(expected)
    expect(projectCompletedMessageParts(parts, options)).toEqual({ items: expected, reportEntries: [] })
  })

  it.each([
    ['reasoning', { type: 'reasoning', text: 'Making another decision', state: 'done' }],
    [
      'report_artifacts',
      {
        type: 'dynamic-tool',
        toolCallId: 'report',
        toolName: 'mcp__cherry__report_artifacts',
        state: 'output-available'
      }
    ]
  ])('keeps prose in process history when %s intervenes before the image', (name, boundary) => {
    const parts = entries([
      { type: 'text', text: 'Earlier narration' },
      boundary,
      generatedImagePart,
      { type: 'reasoning', text: 'Checking the result', state: 'done' },
      { type: 'text', text: 'Done.' }
    ])
    const tail: MessagePartLayoutItem[] = [
      { kind: 'part', key: 2, entry: parts[2] },
      { kind: 'process', key: 3, entries: [parts[3]] },
      { kind: 'part', key: 4, entry: parts[4] }
    ]
    const hasReport = name === 'report_artifacts'
    const process = { kind: 'process', key: 0, entries: hasReport ? [parts[0]] : [parts[0], parts[1]] }

    expect(projectLiveMessageParts(parts, options)).toEqual([
      process,
      ...(hasReport ? [{ kind: 'part', key: 1, entry: parts[1] }] : []),
      ...tail
    ])
    expect(projectCompletedMessageParts(parts, options)).toEqual({
      items: [process, ...tail],
      reportEntries: hasReport ? [parts[1]] : []
    })
  })
})

it.each([true, false])('keeps an in-loop failure in the process before the reply (tool=%s)', (tool) => {
  const parts = entries([
    ...(tool ? [{ type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' }] : []),
    { type: 'data-compaction-anchor', data: { phase: 'in-loop', status: 'failed' } },
    { type: 'text', text: 'Answer' }
  ])
  for (const items of [projectLiveMessageParts(parts), projectCompletedMessageParts(parts).items]) {
    expect(items.map((item) => item.kind)).toEqual(['process', 'part'])
    expect(historyEntries(items)).toEqual(parts.slice(0, -1))
    expect(inlineEntries(items)).toEqual(parts.slice(-1))
  }
})

describe('projectLiveMessageParts', () => {
  it('keeps special parts on their existing side of live process boundaries when enabled', () => {
    const parts = entriesWithSpecialParts()
    const before = projectLiveMessageParts(parts)
    const after = projectLiveMessageParts(parts, { keepIntermediateAssistantText: true })
    const processIndexes = (items: typeof after) =>
      nonTextIndexes(items.flatMap((item) => (item.kind === 'process' ? item.entries : [])))
    const directIndexes = (items: typeof after) =>
      nonTextIndexes(items.flatMap((item) => (item.kind === 'part' ? [item.entry] : [])))

    expect(processIndexes(after)).toEqual(processIndexes(before))
    expect(directIndexes(after)).toEqual(directIndexes(before))
    expect(directIndexes(after)).toContain(9)
    expect(directIndexes(after)).toContain(10)
    expect(directIndexes(after)).toContain(11)
    expect(directIndexes(after)).toContain(15)
    expect(
      after.filter((item) => item.kind === 'part' && item.entry.part.type === 'text').map((item) => item.key)
    ).toEqual([0, 16])
  })

  it('keeps prose between successive tools in the response lane when enabled', () => {
    const layout = projectLiveMessageParts(
      entries([
        { type: 'text', text: 'First update' },
        { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
        { type: 'text', text: 'Second update' },
        { type: 'dynamic-tool', toolCallId: 'edit', toolName: 'Edit', state: 'output-available' },
        { type: 'text', text: 'Final answer' }
      ]),
      { keepIntermediateAssistantText: true }
    )

    expect(layout.map((item) => [item.kind, item.key])).toEqual([
      ['part', 0],
      ['process', 1],
      ['part', 2],
      ['process', 3],
      ['part', 4]
    ])
    expect(indexes(historyEntries(layout))).toEqual([1, 3])
  })

  it('keeps approval-backed AskUserQuestion direct', () => {
    const layout = projectLiveMessageParts(
      entries([
        {
          type: 'dynamic-tool',
          toolCallId: 'ask',
          toolName: 'AskUserQuestion',
          state: 'approval-requested'
        }
      ])
    )

    expect(layout.map((item) => [item.kind, item.key])).toEqual([['part', 0]])
  })

  it('keeps approval-gated tools in one stable process as their state advances', () => {
    const requestedLayout = projectLiveMessageParts(
      entries([
        { type: 'reasoning', text: 'Preparing changes', state: 'done' },
        { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
        {
          type: 'dynamic-tool',
          toolCallId: 'approved',
          toolName: 'Write',
          state: 'approval-requested',
          approval: { id: 'approval-1' }
        },
        { type: 'dynamic-tool', toolCallId: 'edit', toolName: 'Edit', state: 'input-available' }
      ])
    )
    const respondedLayout = projectLiveMessageParts(
      entries([
        { type: 'reasoning', text: 'Preparing changes', state: 'done' },
        { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
        {
          type: 'dynamic-tool',
          toolCallId: 'approved',
          toolName: 'Write',
          state: 'approval-responded',
          approval: { id: 'approval-1', approved: true }
        },
        { type: 'dynamic-tool', toolCallId: 'edit', toolName: 'Edit', state: 'input-available' }
      ])
    )

    expect(requestedLayout.map((item) => [item.kind, item.key])).toEqual([['process', 0]])
    expect(requestedLayout[0].kind === 'process' ? indexes(requestedLayout[0].entries) : []).toEqual([0, 1, 2, 3])
    expect(respondedLayout.map((item) => [item.kind, item.key])).toEqual([['process', 0]])
    expect(respondedLayout[0].kind === 'process' ? indexes(respondedLayout[0].entries) : []).toEqual([0, 1, 2, 3])
  })

  it('does not create visible runs from hidden markers or empty settled reasoning', () => {
    const hiddenOnly = projectLiveMessageParts(
      entries([
        { type: 'step-start' },
        { type: 'source-url' },
        { type: 'source-document' },
        { type: 'data-agent-task-event', data: {} },
        { type: 'data-knowledge-scope', data: { baseIds: ['kb-1'] } },
        { type: 'data-clear', data: {} }
      ])
    )
    const emptyReasoning = projectLiveMessageParts(entries([{ type: 'reasoning', text: '', state: 'done' }]))

    expect(hiddenOnly).toEqual([])
    expect(emptyReasoning).toEqual([])
  })

  it('keeps an addressed open text row mounted before the first suffix arrives', () => {
    const entry = { part: { type: 'text', text: '', state: 'streaming' }, index: 0, partId: 'reply' } as const
    expect(projectLiveMessageParts([entry])).toEqual([{ kind: 'part', key: 'reply', entry }])
    expect(projectLiveMessageParts([{ ...entry, part: { ...entry.part, state: 'done' } }])).toEqual([])
  })

  it('does not let empty settled text or reasoning split a continuous tool run', () => {
    const layout = projectLiveMessageParts(
      entries([
        { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
        { type: 'text', text: '' },
        { type: 'reasoning', text: '   ', state: 'done' },
        { type: 'dynamic-tool', toolCallId: 'edit', toolName: 'Edit', state: 'input-available' }
      ])
    )

    expect(layout).toHaveLength(1)
    expect(layout[0].kind === 'process' ? indexes(layout[0].entries) : []).toEqual([0, 3])
  })

  it('treats provider ellipsis fillers as transparent within a live process run', () => {
    const layout = projectLiveMessageParts(
      entries([
        { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
        { type: 'text', text: '...' },
        { type: 'source-url', url: 'https://example.com' },
        { type: 'text', text: '…' },
        { type: 'dynamic-tool', toolCallId: 'edit', toolName: 'Edit', state: 'input-available' }
      ])
    )

    expect(layout).toHaveLength(1)
    expect(layout[0].kind === 'process' ? indexes(layout[0].entries) : []).toEqual([0, 4])
  })

  it('holds only a process-adjacent trailing ellipsis while the next live part is unknown', () => {
    const processTail = projectLiveMessageParts(
      entries([
        { type: 'reasoning', text: 'Preparing tool call', state: 'done' },
        { type: 'text', text: '...' }
      ])
    )
    const standaloneEllipsis = projectLiveMessageParts(entries([{ type: 'text', text: '...' }]))

    expect(processTail).toHaveLength(1)
    expect(processTail[0].kind === 'process' ? indexes(processTail[0].entries) : []).toEqual([0])
    expect(standaloneEllipsis.map((item) => [item.kind, item.key])).toEqual([['part', 0]])
  })

  it('preserves ordinary prose containing an ellipsis', () => {
    const layout = projectLiveMessageParts(
      entries([
        { type: 'text', text: 'Wait...' },
        { type: 'text', text: '.....' },
        { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'input-available' }
      ])
    )

    expect(layout.map((item) => [item.kind, item.key])).toEqual([['process', 0]])
    expect(layout[0].kind === 'process' ? indexes(layout[0].entries) : []).toEqual([0, 1, 2])
  })

  it('keeps the existing split with the switch off across two tool calls', () => {
    const layout = projectLiveMessageParts(
      entries([
        { type: 'text', text: 'First update' },
        { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
        { type: 'text', text: 'Second update' },
        { type: 'dynamic-tool', toolCallId: 'edit', toolName: 'Edit', state: 'output-available' },
        { type: 'text', text: 'Final answer' }
      ]),
      { keepIntermediateAssistantText: false }
    )

    expect(layout.map((item) => [item.kind, item.key])).toEqual([
      ['process', 0],
      ['part', 4]
    ])
    expect(layout[0].kind === 'process' ? indexes(layout[0].entries) : []).toEqual([0, 1, 2, 3])
  })
})

describe('render_ui parts', () => {
  const genUiParts = (toolName: string, state: string) =>
    entries([
      { type: 'text', text: 'Here are the options.' },
      { type: 'dynamic-tool', toolCallId: 'search', toolName: 'web_search', state: 'output-available' },
      { type: 'dynamic-tool', toolCallId: 'ui', toolName, state }
    ])

  // Catches the UI folded into the collapsed tool history, where the user never sees it.
  it.each(['render_ui', 'mcp__cherry-tools__render_ui', 'mcp__cherry_tools__render_ui'])(
    'keeps %s in the answer while it streams and after it completes',
    (toolName) => {
      expect(indexes(inlineEntries(projectLiveMessageParts(genUiParts(toolName, 'input-streaming'))))).toContain(2)
      const completed = projectCompletedMessageParts(genUiParts(toolName, 'output-available'))
      expect(indexes(inlineEntries(completed.items))).toContain(2)
      expect(indexes(historyEntries(completed.items))).toContain(1)
      expect(indexes(historyEntries(completed.items))).not.toContain(2)
    }
  )

  it('leaves a failed call with the other tool calls', () => {
    const completed = projectCompletedMessageParts(genUiParts('render_ui', 'output-error'))
    expect(indexes(historyEntries(completed.items))).toEqual(expect.arrayContaining([1, 2]))
    expect(indexes(inlineEntries(completed.items))).not.toContain(2)
  })
})

describe('findOpenTextTailIndex', () => {
  it('selects only the final text/code tail while ignoring trailing hidden markers', () => {
    expect(
      findOpenTextTailIndex(
        entries([
          { type: 'text', text: 'Earlier' },
          { type: 'data-code', data: { content: 'const value = 1', language: 'ts' } },
          { type: 'step-start' },
          { type: 'source-url' }
        ])
      )
    ).toBe(1)
  })

  it('returns null when a visible process/value part seals the text tail', () => {
    expect(
      findOpenTextTailIndex(
        entries([
          { type: 'text', text: 'Done' },
          { type: 'data-citation', data: {} },
          { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'input-available' }
        ])
      )
    ).toBeNull()
  })

  it('does not reopen a completed text tail when the turn becomes active again', () => {
    expect(findOpenTextTailIndex(entries([{ type: 'text', text: 'Already complete', state: 'done' }]))).toBeNull()
    expect(findOpenTextTailIndex(entries([{ type: 'text', text: 'Current delta', state: 'streaming' }]))).toBe(0)
  })
})

describe('projectCompletedMessageParts', () => {
  it('keeps ACP media in the answer while folding media from thoughts into process history', () => {
    const parts = entries([
      {
        type: 'file',
        mediaType: 'image/png',
        url: 'data:image/png;base64,aW1hZ2U=',
        providerMetadata: { cherry: { reasoning: true } }
      },
      { type: 'text', text: 'Report' },
      { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,cmVwb3J0' }
    ])
    const completed = projectCompletedMessageParts(parts)
    expect(indexes(historyEntries(completed.items))).toEqual([0])
    expect(indexes(inlineEntries(completed.items))).toEqual([1, 2])
    const live = projectLiveMessageParts(parts)
    expect(live[0]).toMatchObject({ kind: 'process', entries: [{ index: 0 }] })
    expect(live.slice(1).map((item) => item.kind)).toEqual(['part', 'part'])
  })

  it('keeps special parts in their existing completed lanes when enabled', () => {
    const parts = entriesWithSpecialParts()
    const before = projectCompletedMessageParts(parts)
    const after = projectCompletedMessageParts(parts, { keepIntermediateAssistantText: true })

    expect(nonTextIndexes(historyEntries(after.items))).toEqual(nonTextIndexes(historyEntries(before.items)))
    expect(nonTextIndexes(inlineEntries(after.items))).toEqual(nonTextIndexes(inlineEntries(before.items)))
    expect(indexes(after.reportEntries)).toEqual(indexes(before.reportEntries))
    expect(indexes(historyEntries(after.items))).toContain(6)
    expect(indexes(inlineEntries(after.items))).toContain(10)
    expect(indexes(inlineEntries(after.items))).toContain(11)
    expect(indexes(after.reportEntries)).toEqual([15])
    expect(
      inlineEntries(after.items)
        .filter((entry) => entry.part.type === 'text')
        .map((entry) => entry.index)
    ).toEqual([0, 16])
  })

  it('keeps truncation and the last answer outside trailing reasoning while folding ordinary errors', () => {
    const tool = { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' }
    const answer = { type: 'text', text: 'partial answer' }
    const thought = { type: 'reasoning', text: 'Investigating', state: 'done' }
    const limit = { type: 'data-error', data: { finishReason: 'length' } }
    const failure = { type: 'data-error', data: { message: 'failed' } }
    const visible = (...parts: Record<string, unknown>[]) =>
      inlineEntries(projectCompletedMessageParts(entries(parts)).items).map(({ part }) => part)

    expect(visible(thought, limit)).toEqual([limit])
    expect(visible(answer, thought, limit)).toEqual([answer, limit])
    expect(visible(tool, answer, thought, limit)).toEqual([answer, limit])
    expect(visible(answer, thought, failure)).toEqual([])
  })

  it('keeps prose between successive tools in the response lane when enabled', () => {
    const layout = projectCompletedMessageParts(
      entries([
        { type: 'text', text: 'First update' },
        { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
        { type: 'text', text: 'Second update' },
        { type: 'dynamic-tool', toolCallId: 'edit', toolName: 'Edit', state: 'output-available' },
        { type: 'text', text: 'Final answer' }
      ]),
      { keepIntermediateAssistantText: true }
    )

    expect(indexes(historyEntries(layout.items))).toEqual([1, 3])
    expect(indexes(inlineEntries(layout.items))).toEqual([0, 2, 4])
  })

  it('keeps the existing split with the switch off across two tool calls', () => {
    const layout = projectCompletedMessageParts(
      entries([
        { type: 'text', text: 'First update' },
        { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
        { type: 'text', text: 'Second update' },
        { type: 'dynamic-tool', toolCallId: 'edit', toolName: 'Edit', state: 'output-available' },
        { type: 'text', text: 'Final answer' }
      ]),
      { keepIntermediateAssistantText: false }
    )

    expect(indexes(historyEntries(layout.items))).toEqual([0, 1, 2, 3])
    expect(indexes(inlineEntries(layout.items))).toEqual([4])
  })

  it.each([
    [
      [
        { type: 'text', text: 'Answer' },
        { type: 'reasoning', text: 'Trailing thought' }
      ]
    ],
    [[{ type: 'file', url: 'https://example.com/result.png', mediaType: 'image/png' }]]
  ])('keeps a fork link direct without changing the original result grouping: %j', (parts) => {
    const original = entries(parts)
    const marker = {
      part: { type: 'data-agent-session-fork', data: { sourceSessionId: 'parent' } },
      index: parts.length
    } as PartEntry
    const before = projectCompletedMessageParts(original)
    expect(projectCompletedMessageParts([...original, marker])).toEqual({
      ...before,
      items: [...before.items, { kind: 'part', key: marker.index, entry: marker }]
    })
  })

  it('keeps the final answer and its immediately following attachments visible before trailing process activity, and folds them when fallback promotion is disabled', () => {
    const parts = entries([
      { type: 'text', text: 'Initial narration' },
      { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
      { type: 'text', text: 'Final answer' },
      { type: 'file', mediaType: 'image/png', url: 'file:///result.png' },
      { type: 'data-video', data: { filePath: '/tmp/result.mp4' } },
      { type: 'reasoning', text: 'Bookkeeping', state: 'done' },
      { type: 'dynamic-tool', toolCallId: 'cleanup', toolName: 'Cleanup', state: 'output-available' }
    ])
    const layout = projectCompletedMessageParts(parts)
    const guarded = projectCompletedMessageParts(parts, { promoteFallbackAnswer: false })

    expect(layout.items).toEqual([
      { kind: 'process', key: 0, entries: [parts[0], parts[1]] },
      { kind: 'part', key: 2, entry: parts[2] },
      { kind: 'part', key: 3, entry: parts[3] },
      { kind: 'part', key: 4, entry: parts[4] },
      { kind: 'process', key: 5, entries: [parts[5], parts[6]] }
    ])
    expect(indexes(inlineEntries(layout.items))).toEqual([2, 3, 4])
    expect(indexes(historyEntries(layout.items))).toEqual([0, 1, 5, 6])
    expect(indexes(inlineEntries(guarded.items))).toEqual([])
    expect(indexes(historyEntries(guarded.items))).toEqual([0, 1, 2, 3, 4, 5, 6])
  })

  it('promotes only the final prose paragraph before a trailing completed tool while keeping earlier interleaved attachments in process', () => {
    const parts = entries([
      { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
      { type: 'text', text: 'First answer paragraph' },
      { type: 'file', mediaType: 'image/png', url: 'file:///result.png' },
      { type: 'text', text: 'Second answer paragraph' },
      { type: 'dynamic-tool', toolCallId: 'cleanup', toolName: 'Cleanup', state: 'output-available' }
    ])
    const layout = projectCompletedMessageParts(parts)
    const guarded = projectCompletedMessageParts(parts, { promoteFallbackAnswer: false })

    expect(layout.items).toEqual([
      { kind: 'process', key: 0, entries: [parts[0], parts[1], parts[2]] },
      { kind: 'part', key: 3, entry: parts[3] },
      { kind: 'process', key: 4, entries: [parts[4]] }
    ])
    expect(indexes(historyEntries(layout.items))).toEqual([0, 1, 2, 4])
    expect(indexes(inlineEntries(layout.items))).toEqual([3])
    expect(indexes(historyEntries(guarded.items))).toEqual([0, 1, 2, 3, 4])
    expect(indexes(inlineEntries(guarded.items))).toEqual([])
  })

  it('keeps QA case 2 answer text with Markdown table visible when followed by a completed trailing tool', () => {
    const answerText = '| Item | Score |\n| --- | --- |\n| A | 10 |\n\n**Summary:** Option A wins.'
    const parts = entries([
      { type: 'text', text: 'Checking options first.' },
      { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
      { type: 'text', text: answerText },
      { type: 'dynamic-tool', toolCallId: 'mem', toolName: 'memory', state: 'output-available' }
    ])

    expect(projectCompletedMessageParts(parts, { keepIntermediateAssistantText: false }).items).toEqual([
      { kind: 'process', key: 0, entries: [parts[0], parts[1]] },
      { kind: 'part', key: 2, entry: parts[2] },
      { kind: 'process', key: 3, entries: [parts[3]] }
    ])
  })

  it('keeps QA case 3 answer text visible between reasoning and a completed trailing memory tool', () => {
    const parts = entries([
      { type: 'reasoning', text: 'Analyzing options', state: 'done' },
      { type: 'text', text: '| Option | Result |\n| --- | --- |\n| B | OK |\n\nClosing summary.' },
      { type: 'dynamic-tool', toolCallId: 'mem', toolName: 'memory', state: 'output-available' }
    ])

    expect(projectCompletedMessageParts(parts, { keepIntermediateAssistantText: false }).items).toEqual([
      { kind: 'process', key: 0, entries: [parts[0]] },
      { kind: 'part', key: 1, entry: parts[1] },
      { kind: 'process', key: 2, entries: [parts[2]] }
    ])
  })

  it('keeps QA case 1 text -> tool -> final text in a single process group above the answer', () => {
    const parts = entries([
      { type: 'text', text: 'Checking files.' },
      { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
      { type: 'text', text: 'Final answer.' }
    ])

    expect(projectCompletedMessageParts(parts, { keepIntermediateAssistantText: false }).items).toEqual([
      { kind: 'process', key: 0, entries: [parts[0], parts[1]] },
      { kind: 'part', key: 2, entry: parts[2] }
    ])
  })

  it.each(['output-error', 'output-denied', 'approval-requested', 'input-available'] as const)(
    'does not promote prose before a trailing tool in state %s',
    (state) => {
      const parts = entries([
        { type: 'text', text: 'Mid-turn narration' },
        { type: 'dynamic-tool', toolCallId: 'mem', toolName: 'memory', state }
      ])

      expect(indexes(inlineEntries(projectCompletedMessageParts(parts).items))).toEqual([])
      expect(indexes(historyEntries(projectCompletedMessageParts(parts).items))).toEqual([0, 1])
    }
  )

  it('does not promote prose before a historical_tool record', () => {
    const parts = entries([
      { type: 'text', text: 'Historical narration' },
      { type: 'dynamic-tool', toolCallId: 'hist', toolName: 'historical_tool', state: 'output-available' }
    ])

    expect(indexes(inlineEntries(projectCompletedMessageParts(parts).items))).toEqual([])
    expect(indexes(historyEntries(projectCompletedMessageParts(parts).items))).toEqual([0, 1])
  })

  it('does not promote standalone attachments before a trailing completed tool when no answer text precedes them', () => {
    const parts = entries([
      { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
      { type: 'file', mediaType: 'image/png', url: 'file:///result.png' },
      { type: 'dynamic-tool', toolCallId: 'cleanup', toolName: 'Cleanup', state: 'output-available' }
    ])

    expect(indexes(inlineEntries(projectCompletedMessageParts(parts).items))).toEqual([])
    expect(indexes(historyEntries(projectCompletedMessageParts(parts).items))).toEqual([0, 1, 2])
  })

  it('does not let hidden transport markers split associated final-answer values', () => {
    const layout = projectCompletedMessageParts(
      entries([
        { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
        { type: 'text', text: 'Final answer' },
        { type: 'data-citation', data: {} },
        { type: 'file', mediaType: 'image/png', url: 'file:///result.png' }
      ])
    )

    expect(indexes(historyEntries(layout.items))).toEqual([0])
    expect(indexes(inlineEntries(layout.items))).toEqual([1, 3])
  })

  it('leaves pure text entirely in the result', () => {
    const layout = projectCompletedMessageParts(
      entries([
        { type: 'text', text: 'First paragraph' },
        { type: 'data-code', data: { content: 'answer()', language: 'ts' } },
        { type: 'data-translation', data: { content: 'Translated answer' } }
      ])
    )

    expect(indexes(inlineEntries(layout.items))).toEqual([0, 1, 2])
    expect(historyEntries(layout.items)).toEqual([])
  })

  it('does not let an empty settled tail replace the last substantive answer', () => {
    const layout = projectCompletedMessageParts(
      entries([
        { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
        { type: 'text', text: 'Final answer' },
        { type: 'text', text: '' }
      ])
    )

    expect(indexes(inlineEntries(layout.items))).toEqual([1])
    expect(indexes(historyEntries(layout.items))).toEqual([0])
  })

  it('lets an associated result value cross an empty terminal content part', () => {
    const layout = projectCompletedMessageParts(
      entries([
        { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
        { type: 'text', text: 'Final answer' },
        { type: 'text', text: '' },
        { type: 'file', mediaType: 'application/pdf', url: 'file:///result.pdf' }
      ])
    )

    expect(indexes(historyEntries(layout.items))).toEqual([0])
    expect(indexes(inlineEntries(layout.items))).toEqual([1, 3])
  })

  it('removes only tool-bound ellipsis fillers from completed projection', () => {
    const layout = projectCompletedMessageParts(
      entries([
        { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
        { type: 'text', text: '...' },
        { type: 'dynamic-tool', toolCallId: 'edit', toolName: 'Edit', state: 'output-available' },
        { type: 'text', text: 'Final answer...' }
      ])
    )
    const ellipsisAnswer = projectCompletedMessageParts(
      entries([
        { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
        { type: 'text', text: '...' }
      ])
    )

    expect(indexes(historyEntries(layout.items))).toEqual([0, 2])
    expect(indexes(inlineEntries(layout.items))).toEqual([3])
    expect(indexes(historyEntries(ellipsisAnswer.items))).toEqual([0])
    expect(indexes(inlineEntries(ellipsisAnswer.items))).toEqual([1])
  })

  it('keeps a value-only response and a final value tail outside process history', () => {
    const pureValues = projectCompletedMessageParts(
      entries([
        { type: 'data-error', data: { message: 'Failed' } },
        { type: 'file', mediaType: 'image/png', url: 'file:///result.png' },
        { type: 'data-video', data: { filePath: '/tmp/result.mp4' } }
      ])
    )
    const trailingValues = projectCompletedMessageParts(
      entries([
        { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
        { type: 'source-url', url: 'https://example.com' },
        { type: 'file', mediaType: 'application/pdf', url: 'file:///result.pdf' }
      ])
    )

    expect(indexes(inlineEntries(pureValues.items))).toEqual([0, 1, 2])
    expect(historyEntries(pureValues.items)).toEqual([])
    expect(indexes(historyEntries(trailingValues.items))).toEqual([0])
    expect(indexes(inlineEntries(trailingValues.items))).toEqual([2])
  })

  it('preserves an interleaved AskUser boundary between completed tool groups', () => {
    const layout = projectCompletedMessageParts(
      entries([
        { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
        {
          type: 'dynamic-tool',
          toolCallId: 'ask',
          toolName: 'AskUserQuestion',
          state: 'output-available'
        },
        { type: 'dynamic-tool', toolCallId: 'edit', toolName: 'Edit', state: 'output-available' },
        { type: 'text', text: 'Final answer' }
      ])
    )

    expect(layout.items.map((item) => [item.kind, item.key])).toEqual([
      ['process', 0],
      ['part', 1],
      ['process', 2],
      ['part', 3]
    ])
  })

  it('keeps the introduction and search narration on either side of AskUserQuestion after Stop', () => {
    const layout = projectCompletedMessageParts(
      entries([
        { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
        { type: 'text', text: 'PR review result' },
        {
          type: 'dynamic-tool',
          toolCallId: 'ask',
          toolName: 'AskUserQuestion',
          state: 'output-available'
        },
        { type: 'text', text: 'I will search now' },
        { type: 'dynamic-tool', toolCallId: 'search', toolName: 'Search', state: 'output-error' }
      ])
    )

    expect(layout.items.map((item) => (item.kind === 'process' ? indexes(item.entries) : item.entry.index))).toEqual([
      [0, 1],
      2,
      [3, 4]
    ])
  })

  it('extracts report_artifacts without letting it split the final answer result', () => {
    const layout = projectCompletedMessageParts(
      entries([
        { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
        { type: 'text', text: 'Final answer' },
        {
          type: 'dynamic-tool',
          toolCallId: 'report',
          toolName: 'mcp__cherry__report_artifacts',
          state: 'output-available'
        },
        { type: 'file', mediaType: 'text/markdown', url: 'file:///report.md' }
      ])
    )

    expect(indexes(historyEntries(layout.items))).toEqual([0])
    expect(indexes(inlineEntries(layout.items))).toEqual([1, 3])
    expect(indexes(layout.reportEntries)).toEqual([2])
  })
})

// Imported tools must remain between the reasoning steps that surround them.
it('preserves imported reasoning and tool chronology outside the answer lane', () => {
  const parts = entries([
    { type: 'reasoning', text: 'First thought', state: 'done' },
    {
      type: 'dynamic-tool',
      toolName: 'deepseek_search',
      toolCallId: 'search',
      state: 'output-available',
      input: { queries: ['question'] },
      output: { results: [], status: 'FINISHED' }
    },
    { type: 'reasoning', text: 'Second thought', state: 'done' },
    {
      type: 'dynamic-tool',
      toolName: 'deepseek_open',
      toolCallId: 'open',
      state: 'output-available',
      input: { url: 'https://example.com' },
      output: { status: 'FINISHED' }
    },
    { type: 'text', text: 'Final answer' },
    { type: 'data-imported-status', data: { status: 'INCOMPLETE' } }
  ])
  const layout = projectCompletedMessageParts(parts, { keepIntermediateAssistantText: true })
  expect(indexes(historyEntries(layout.items))).toEqual([0, 1, 2, 3])
  expect(indexes(inlineEntries(layout.items))).toEqual([4, 5])
})

it('renders markdown agent plans inline while hiding entries-only and removed plans from the message stream', () => {
  const layout = projectCompletedMessageParts(
    entries([
      { type: 'data-agent-plan', data: { markdown: { content: '- Step 1', path: '/tmp/plan.md' } } },
      {
        type: 'data-agent-plan',
        data: { entries: [{ content: 'Step 1', priority: 'medium', status: 'in_progress' }] }
      },
      { type: 'data-agent-plan', data: { removed: true } },
      { type: 'text', text: 'Final answer' }
    ])
  )
  expect(indexes(historyEntries(layout.items))).toEqual([])
  expect(indexes(inlineEntries(layout.items))).toEqual([0, 3])

  const liveHidden = projectLiveMessageParts(
    entries([
      {
        type: 'data-agent-plan',
        data: { entries: [{ content: 'Step 1', priority: 'medium', status: 'in_progress' }] }
      },
      { type: 'data-agent-plan', data: { removed: true } }
    ])
  )
  expect(liveHidden).toEqual([])
})

it('hides task-list and todo tool calls from live and completed layouts while keeping approvals and TaskOutput/TaskStop visible', () => {
  const hiddenTools = [
    { type: 'dynamic-tool', toolCallId: 't1', toolName: 'TodoWrite', state: 'output-available', input: { todos: [] } },
    {
      type: 'dynamic-tool',
      toolCallId: 't2',
      toolName: 'todo_write',
      state: 'input-available',
      input: { steps: [] },
      callProviderMetadata: { cherry: { canonicalTool: { kind: 'todo_write', todos: [] } } }
    },
    {
      type: 'dynamic-tool',
      toolCallId: 't3',
      toolName: 'TaskCreate',
      state: 'output-available',
      input: { subject: 'A' }
    },
    {
      type: 'dynamic-tool',
      toolCallId: 't4',
      toolName: 'TaskUpdate',
      state: 'output-available',
      input: { taskId: '1' }
    },
    { type: 'dynamic-tool', toolCallId: 't5', toolName: 'TaskList', state: 'output-available', input: {} },
    { type: 'dynamic-tool', toolCallId: 't6', toolName: 'TaskGet', state: 'output-available', input: { taskId: '1' } }
  ]
  const approvalTodo = {
    type: 'dynamic-tool',
    toolCallId: 't-approval',
    toolName: 'TodoWrite',
    state: 'approval-requested',
    approval: { id: 'apr-1' },
    input: { todos: [] }
  }
  const taskOutput = {
    type: 'dynamic-tool',
    toolCallId: 't-output',
    toolName: 'TaskOutput',
    state: 'output-available',
    input: { task_id: 'shell-1' }
  }
  const taskStop = {
    type: 'dynamic-tool',
    toolCallId: 't-stop',
    toolName: 'TaskStop',
    state: 'output-available',
    input: { task_id: 'shell-1' }
  }

  const parts = entries([...hiddenTools, approvalTodo, taskOutput, taskStop, { type: 'text', text: 'Done' }])
  const completed = projectCompletedMessageParts(parts)
  expect(indexes(historyEntries(completed.items))).toEqual([6, 7, 8])
  expect(indexes(inlineEntries(completed.items))).toEqual([9])

  const live = projectLiveMessageParts(entries(hiddenTools))
  expect(live).toEqual([])
})

it('folds session messages into process history when a main answer follows, without splitting tool groups, and keeps trailing ones inline otherwise', () => {
  const canonicalLayout = projectCompletedMessageParts(
    entries([
      { type: 'dynamic-tool', toolCallId: 't1', toolName: 'Read', state: 'output-available' },
      {
        type: 'text',
        text: 'Canonical summary',
        providerMetadata: {
          cherry: {
            subagentMessage: {
              messageId: 'm3',
              direction: 'incoming',
              senderSessionId: 'child',
              recipientSessionId: 'root'
            }
          }
        }
      },
      {
        type: 'text',
        text: '   ',
        providerMetadata: {
          cherry: {
            subagentMessage: {
              messageId: 'm4',
              senderSessionId: 'child',
              recipientSessionId: 'root'
            }
          }
        }
      },
      { type: 'dynamic-tool', toolCallId: 't2', toolName: 'Read', state: 'output-available' },
      { type: 'text', text: 'Done' }
    ])
  )
  expect(canonicalLayout.items.filter((item) => item.kind === 'process')).toHaveLength(1)
  expect(indexes(historyEntries(canonicalLayout.items))).toEqual([0, 1, 3])
  expect(indexes(inlineEntries(canonicalLayout.items))).toEqual([4])

  const trailingOnlyLayout = projectCompletedMessageParts(
    entries([
      { type: 'dynamic-tool', toolCallId: 't1', toolName: 'Read', state: 'output-available' },
      {
        type: 'text',
        text: 'Trailing summary',
        providerMetadata: {
          cherry: {
            subagentMessage: {
              messageId: 'm5',
              direction: 'incoming',
              senderSessionId: 'child',
              recipientSessionId: 'root'
            }
          }
        }
      }
    ])
  )
  expect(indexes(historyEntries(trailingOnlyLayout.items))).toEqual([0])
  expect(indexes(inlineEntries(trailingOnlyLayout.items))).toEqual([1])

  const emptyOnly = projectLiveMessageParts(
    entries([
      {
        type: 'text',
        text: '',
        providerMetadata: { cherry: { subagentMessage: { messageId: 'm2' } } }
      }
    ])
  )
  expect(emptyOnly).toEqual([])
})

it('keeps canonical ACP AskUserQuestion parts inline instead of folding into process history', () => {
  const layout = projectCompletedMessageParts(
    entries([
      { type: 'reasoning', text: 'Thinking', state: 'done' },
      {
        type: 'dynamic-tool',
        toolCallId: 'acp-ask-inline',
        toolName: 'AskUserQuestion',
        state: 'output-available',
        input: {
          questions: [
            {
              question: 'Deploy target?',
              header: 'Deploy target?',
              multiSelect: false,
              options: [{ label: 'Staging' }, { label: 'Prod' }]
            }
          ]
        },
        callProviderMetadata: {
          cherry: {
            canonicalTool: {
              kind: 'ask_user_question',
              rawName: 'AskUserQuestion',
              questions: [
                {
                  question: 'Deploy target?',
                  header: 'Deploy target?',
                  multiSelect: false,
                  options: [{ label: 'Staging' }, { label: 'Prod' }]
                }
              ],
              answers: { 'Deploy target?': 'Prod' }
            }
          }
        },
        output: { answers: { 'Deploy target?': 'Prod' } }
      },
      { type: 'text', text: 'Proceeding with Prod.' }
    ])
  )

  expect(indexes(historyEntries(layout.items))).toEqual([0])
  expect(indexes(inlineEntries(layout.items))).toEqual([1, 2])
})

describe('classifyMessagePart and getPartHistoryKind', () => {
  it('classifies hidden, report, subagent-message, process, inline, and content parts consistently', () => {
    const hiddenPart = { type: 'step-start' } as CherryMessagePart
    const reportPart = {
      type: 'dynamic-tool',
      toolCallId: 'rep-1',
      toolName: 'report_artifacts',
      state: 'output-available'
    } as unknown as CherryMessagePart
    const subagentMsgPart = {
      type: 'text',
      text: 'Summary from worker',
      providerMetadata: {
        cherry: {
          subagentMessage: { messageId: 'm1', direction: 'incoming', senderSessionId: 's1' }
        }
      }
    } as unknown as CherryMessagePart
    const processToolPart = {
      type: 'dynamic-tool',
      toolCallId: 'read-1',
      toolName: 'Read',
      state: 'output-available'
    } as unknown as CherryMessagePart
    const askPart = {
      type: 'dynamic-tool',
      toolCallId: 'ask-1',
      toolName: 'AskUserQuestion',
      state: 'output-available'
    } as unknown as CherryMessagePart
    const textPart = { type: 'text', text: 'Intermediate note' } as CherryMessagePart

    expect(classifyMessagePart(hiddenPart)).toBe('hidden')
    expect(classifyMessagePart(reportPart)).toBe('report')
    expect(classifyMessagePart(subagentMsgPart)).toBe('subagent-message')
    expect(classifyMessagePart(processToolPart)).toBe('process')
    expect(classifyMessagePart(askPart)).toBe('inline')
    expect(classifyMessagePart(textPart)).toBe('content')
    expect(classifyMessagePart(textPart, { keepIntermediateAssistantText: true })).toBe('inline')
    expect(classifyMessagePart(subagentMsgPart, { keepIntermediateAssistantText: true })).toBe('subagent-message')
  })

  it('derives history run kinds for process, images, video, barrier, and content', () => {
    const reasoning = { type: 'reasoning', text: 'Thinking', state: 'done' } as CherryMessagePart
    const imageFile = { type: 'file', url: 'file:///a.png', mediaType: 'image/png' } as CherryMessagePart
    const videoPart = { type: 'data-video', data: { filePath: '/a.mp4' } } as unknown as CherryMessagePart
    const plainText = { type: 'text', text: 'Hello' } as CherryMessagePart

    expect(getPartHistoryKind(reasoning)).toBe('process')
    expect(getPartHistoryKind(imageFile)).toBe('images')
    expect(getPartHistoryKind(videoPart)).toBe('video')
    expect(getPartHistoryKind(plainText)).toBe('content')
    expect(getPartHistoryKind(plainText, true)).toBe('barrier')
  })
})

describe.each(['TodoWrite', 'todo_write', 'SetTodoList', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'])(
  '%s plan visibility',
  (toolName) => {
    const canonical = toolName.startsWith('Task')
      ? { kind: 'task_control', action: toolName.slice(4).toLowerCase() }
      : { kind: 'todo_write', todos: [] }
    const failed = { callProviderMetadata: { cherry: { canonicalTool: { ...canonical, status: 'failed' } } } }
    const base = {
      type: 'dynamic-tool',
      toolName,
      toolCallId: 'plan',
      input: {},
      state: 'output-available',
      ...(toolName === 'SetTodoList' && { callProviderMetadata: { cherry: { canonicalTool: canonical } } })
    }
    function checkLayouts(cases: Record<string, unknown>[], visible: boolean) {
      const parts = entries(cases.map((overrides, index) => ({ ...base, ...overrides, toolCallId: String(index) })))
      const expected = visible ? indexes(parts) : []
      expect(indexes(historyEntries(projectLiveMessageParts(parts)))).toEqual(expected)
      expect(indexes(historyEntries(projectCompletedMessageParts(parts).items))).toEqual(expected)
      if (!visible) expect(parts.map(({ part }) => classifyMessagePart(part))).toEqual(parts.map(() => 'hidden'))
    }
    it('keeps failures, denials and approval requests in activity', () => {
      checkLayouts(
        [
          { state: 'output-error', errorText: 'Cannot save' },
          { state: 'output-denied', approval: { id: 'a', approved: false } },
          { state: 'approval-responded', approval: { id: 'a', approved: false } },
          { state: 'approval-requested', approval: { id: 'a' } },
          { ...failed, output: { error: 'Unavailable' } },
          { ...failed, output: { $deferredToolResult: { topicId: 't', messageId: 'm', toolCallId: '5' } } },
          { output: { isError: true, content: [{ type: 'text', text: 'Unavailable' }] } },
          { output: { isError: true, content: 'Cannot save' } },
          ...(toolName === 'TaskUpdate'
            ? [
                { output: { success: false, error: 'Unavailable' } },
                { output: { success: false, content: 'Task unavailable' } },
                { output: { success: false, content: [{ type: 'text', text: 'Task unavailable' }] } }
              ]
            : [])
        ],
        true
      )
    })
    it('hides successful, running and explicitly hidden calls', () => {
      checkLayouts(
        [
          { output: { success: true } },
          { output: { success: true, content: 'Updated' } },
          { state: 'input-available' },
          { state: 'input-streaming' },
          { state: 'approval-responded', approval: { id: 'a', approved: true } },
          { ...failed, preliminary: true, output: { isError: true } },
          { state: 'output-error', errorText: 'Unavailable', providerMetadata: { cherry: { hidden: true } } }
        ],
        false
      )
    })
  }
)

describe('message phase classification', () => {
  it.each([
    ['codex', { codex: { itemId: 'c1', kind: 'agentMessage', phase: 'commentary' } }],
    ['openai', { openai: { itemId: 'msg_1', phase: 'commentary' } }],
    ['pi textSignature', { pi: { textSignature: JSON.stringify({ v: 1, id: 'msg_1', phase: 'commentary' }) } }]
  ] as const)(
    'folds %s commentary before final_answer even without an intervening tool call',
    (_label, commentaryMeta) => {
      const parts = entries([
        { type: 'text', text: 'Checking config.', providerMetadata: commentaryMeta },
        { type: 'text', text: 'Updated the config.', providerMetadata: { codex: { phase: 'final_answer' } } }
      ])

      expect(projectCompletedMessageParts(parts, { keepIntermediateAssistantText: false }).items).toEqual([
        { kind: 'process', key: 0, entries: [parts[0]] },
        { kind: 'part', key: 1, entry: parts[1] }
      ])
      expect(projectLiveMessageParts(parts, { keepIntermediateAssistantText: false })).toEqual([
        { kind: 'process', key: 0, entries: [parts[0]] },
        { kind: 'part', key: 1, entry: parts[1] }
      ])
      expect(projectLiveMessageParts(parts, { keepIntermediateAssistantText: true })).toEqual([
        { kind: 'part', key: 0, entry: parts[0] },
        { kind: 'part', key: 1, entry: parts[1] }
      ])
      expect(projectCompletedMessageParts(parts, { keepIntermediateAssistantText: true }).items).toEqual([
        { kind: 'part', key: 0, entry: parts[0] },
        { kind: 'part', key: 1, entry: parts[1] }
      ])
    }
  )

  it('falls back to commentary-only text in completed layout and simplified results while keeping it hidden while active or unpromoted', () => {
    const parts = entries([
      { type: 'text', text: 'Inspecting workspace.', providerMetadata: { codex: { phase: 'commentary' } } }
    ])

    expect(projectCompletedMessageParts(parts, { keepIntermediateAssistantText: false }).items).toEqual([
      { kind: 'part', key: 0, entry: parts[0] }
    ])
    expect(
      projectCompletedMessageParts(parts, { keepIntermediateAssistantText: false, promoteFallbackAnswer: false }).items
    ).toEqual([{ kind: 'process', key: 0, entries: [parts[0]] }])
    expect(projectResultsOnly(parts, false)).toEqual([parts[0]])
    expect(projectResultsOnly(parts, true)).toEqual([])
  })

  it.each([
    ['codex', { codex: { itemId: 'c1', kind: 'agentMessage', phase: 'commentary' } }],
    ['openai', { openai: { itemId: 'msg_1', phase: 'commentary' } }],
    ['pi textSignature', { pi: { textSignature: JSON.stringify({ v: 1, id: 'msg_1', phase: 'commentary' }) } }]
  ] as const)(
    'promotes trailing %s commentary text after a tool when no other non-commentary answer is visible',
    (_label, commentaryMeta) => {
      const parts = entries([
        { type: 'text', text: 'Inspecting workspace.', providerMetadata: commentaryMeta },
        { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
        { type: 'text', text: 'Final commentary answer.', providerMetadata: commentaryMeta }
      ])

      expect(projectCompletedMessageParts(parts, { keepIntermediateAssistantText: false }).items).toEqual([
        { kind: 'process', key: 0, entries: [parts[0], parts[1]] },
        { kind: 'part', key: 2, entry: parts[2] }
      ])
      expect(projectResultsOnly(parts, false)).toEqual([parts[2]])
      expect(projectResultsOnly(parts, true)).toEqual([])
    }
  )

  it('promotes only the final commentary answer before a completed trailing tool in the combined case', () => {
    const commentaryMeta = { openai: { itemId: 'msg_c', phase: 'commentary' } }
    const parts = entries([
      { type: 'text', text: 'Checking first.', providerMetadata: commentaryMeta },
      { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
      { type: 'text', text: 'Final answer table.', providerMetadata: commentaryMeta },
      { type: 'dynamic-tool', toolCallId: 'mem', toolName: 'memory', state: 'output-available' }
    ])

    expect(projectCompletedMessageParts(parts, { keepIntermediateAssistantText: false }).items).toEqual([
      { kind: 'process', key: 0, entries: [parts[0], parts[1]] },
      { kind: 'part', key: 2, entry: parts[2] },
      { kind: 'process', key: 3, entries: [parts[3]] }
    ])
  })

  it('suppresses commentary fallback when a partial_answer or inline result is already visible', () => {
    const withPartial = entries([
      { type: 'text', text: 'First section.', providerMetadata: { codex: { phase: 'partial_answer' } } },
      { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
      { type: 'text', text: 'Saving notes...', providerMetadata: { codex: { phase: 'commentary' } } }
    ])
    const withImage = entries([
      { type: 'text', text: 'Generating now.', providerMetadata: { openai: { phase: 'commentary' } } },
      generatedImagePart,
      { type: 'text', text: 'Checking output...', providerMetadata: { openai: { phase: 'commentary' } } }
    ])

    expect(projectCompletedMessageParts(withPartial, { keepIntermediateAssistantText: false }).items).toEqual([
      { kind: 'part', key: 0, entry: withPartial[0] },
      { kind: 'process', key: 1, entries: [withPartial[1], withPartial[2]] }
    ])
    expect(projectCompletedMessageParts(withImage, { keepIntermediateAssistantText: false }).items).toEqual([
      { kind: 'process', key: 0, entries: [withImage[0]] },
      { kind: 'part', key: 1, entry: withImage[1] },
      { kind: 'process', key: 2, entries: [withImage[2]] }
    ])
  })

  it('does not promote commentary before an inline image result as an introduction', () => {
    const parts = entries([
      { type: 'text', text: 'Generating the image now.', providerMetadata: { openai: { phase: 'commentary' } } },
      generatedImagePart,
      { type: 'text', text: 'Here is the image.', providerMetadata: { openai: { phase: 'final_answer' } } }
    ])

    expect(projectCompletedMessageParts(parts, { keepIntermediateAssistantText: false }).items).toEqual([
      { kind: 'process', key: 0, entries: [parts[0]] },
      { kind: 'part', key: 1, entry: parts[1] },
      { kind: 'part', key: 2, entry: parts[2] }
    ])
  })

  it('keeps partial_answer visible outside process groups even when intermediate text folding is on', () => {
    const parts = entries([
      { type: 'text', text: 'First section of answer.', providerMetadata: { codex: { phase: 'partial_answer' } } },
      { type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' },
      { type: 'text', text: 'Remaining answer.', providerMetadata: { codex: { phase: 'final_answer' } } }
    ])

    expect(projectCompletedMessageParts(parts, { keepIntermediateAssistantText: false }).items).toEqual([
      { kind: 'part', key: 0, entry: parts[0] },
      { kind: 'process', key: 1, entries: [parts[1]] },
      { kind: 'part', key: 2, entry: parts[2] }
    ])
  })
})

describe('Read image inline layout', () => {
  it.each([
    [
      'inline Pi PNG',
      {
        type: 'dynamic-tool',
        toolCallId: 'read-img-1',
        toolName: 'read',
        state: 'output-available',
        input: { path: '/workspace/a.png' },
        output: { content: [{ type: 'image', data: 'UE5H', mimeType: 'image/png' }], isError: false },
        callProviderMetadata: { cherry: { canonicalTool: { kind: 'read', filePath: '/workspace/a.png' } } }
      }
    ],
    [
      'resource_link JPEG',
      {
        type: 'dynamic-tool',
        toolCallId: 'read-img-2',
        toolName: 'read',
        state: 'output-available',
        input: { path: '/workspace/a.jpg' },
        output: {
          content: [
            {
              type: 'resource_link',
              uri: 'cherry-media://tool-result/agent-session%3As1/m/read-img-2/0',
              name: 'image',
              mimeType: 'image/jpeg'
            }
          ],
          isError: false
        },
        callProviderMetadata: { cherry: { canonicalTool: { kind: 'read', filePath: '/workspace/a.jpg' } } }
      }
    ],
    [
      'deferred with hasToolMedia',
      {
        type: 'dynamic-tool',
        toolCallId: 'read-img-3',
        toolName: 'read',
        state: 'output-available',
        input: { path: '/workspace/no-ext' },
        output: {
          $deferredToolResult: { topicId: 'agent-session:s1', messageId: 'm', toolCallId: 'read-img-3' },
          hasToolMedia: true
        },
        callProviderMetadata: { cherry: { canonicalTool: { kind: 'read', filePath: '/workspace/no-ext' } } }
      }
    ],
    [
      'legacy deferred image path',
      {
        type: 'dynamic-tool',
        toolCallId: 'read-img-4',
        toolName: 'Read',
        state: 'output-available',
        input: { file_path: '/workspace/legacy.png' },
        output: {
          $deferredToolResult: { topicId: 'agent-session:s1', messageId: 'm', toolCallId: 'read-img-4' }
        }
      }
    ],
    [
      'user-audience third-party MCP PNG',
      {
        type: 'dynamic-tool',
        toolCallId: 'mcp-read-user',
        toolName: 'mcp__other__read',
        state: 'output-available',
        input: { path: '/workspace/a.png' },
        output: {
          content: [{ type: 'image', data: 'UE5H', mimeType: 'image/png', annotations: { audience: ['user'] } }]
        }
      }
    ]
  ])('keeps %s outside the collapsed process group in live and completed layouts', (_label, readPart) => {
    const parts = entries([
      { type: 'reasoning', text: 'Checking', state: 'done' },
      readPart,
      { type: 'text', text: 'Done.' }
    ])
    const completed = projectCompletedMessageParts(parts)
    const live = projectLiveMessageParts(parts)
    expect(indexes(inlineEntries(completed.items))).toContain(1)
    expect(indexes(historyEntries(completed.items))).not.toContain(1)
    expect(indexes(inlineEntries(live))).toContain(1)
    expect(indexes(historyEntries(live))).not.toContain(1)
  })

  it.each([
    [
      'text Read',
      {
        type: 'dynamic-tool',
        toolCallId: 'read-txt',
        toolName: 'Read',
        state: 'output-available',
        input: { file_path: '/workspace/a.ts' },
        output: 'const x = 1'
      }
    ],
    [
      'deferred text Read',
      {
        type: 'dynamic-tool',
        toolCallId: 'read-txt-def',
        toolName: 'Read',
        state: 'output-available',
        input: { file_path: '/workspace/a.ts' },
        output: { $deferredToolResult: { topicId: 't', messageId: 'm', toolCallId: 'read-txt-def' } }
      }
    ],
    [
      'failed image Read (output-error)',
      {
        type: 'dynamic-tool',
        toolCallId: 'read-err',
        toolName: 'Read',
        state: 'output-error',
        input: { file_path: '/workspace/a.png' },
        errorText: 'ENOENT'
      }
    ],
    [
      'failed image Read (isError: true)',
      {
        type: 'dynamic-tool',
        toolCallId: 'read-err-2',
        toolName: 'read',
        state: 'output-available',
        input: { path: '/workspace/a.png' },
        output: { content: [{ type: 'image', data: 'UE5H', mimeType: 'image/png' }], isError: true },
        callProviderMetadata: { cherry: { canonicalTool: { kind: 'read', filePath: '/workspace/a.png' } } }
      }
    ],
    [
      'SVG Read',
      {
        type: 'dynamic-tool',
        toolCallId: 'read-svg',
        toolName: 'Read',
        state: 'output-available',
        input: { file_path: '/workspace/icon.svg' },
        output: { content: [{ type: 'image', data: 'PHN2Zz4=', mimeType: 'image/svg+xml' }] }
      }
    ],
    [
      'unannotated third-party MCP PNG (stays in process group for compact filmstrip)',
      {
        type: 'dynamic-tool',
        toolCallId: 'mcp-screenshot',
        toolName: 'mcp__playwright__screenshot',
        state: 'output-available',
        input: {},
        output: { content: [{ type: 'image', data: 'UE5H', mimeType: 'image/png' }] }
      }
    ],
    [
      'assistant-audience third-party MCP PNG',
      {
        type: 'dynamic-tool',
        toolCallId: 'mcp-assistant-shot',
        toolName: 'mcp__playwright__screenshot',
        state: 'output-available',
        input: {},
        output: {
          content: [{ type: 'image', data: 'UE5H', mimeType: 'image/png', annotations: { audience: ['assistant'] } }]
        }
      }
    ],
    [
      'text-only third-party MCP tool',
      {
        type: 'dynamic-tool',
        toolCallId: 'mcp-text-only',
        toolName: 'mcp__other__read',
        state: 'output-available',
        input: { path: '/workspace/a.txt' },
        output: { content: [{ type: 'text', text: 'plain text' }] }
      }
    ]
  ])('keeps %s folded inside process history', (_label, readPart) => {
    const parts = entries([readPart, { type: 'text', text: 'Done.' }])
    const completed = projectCompletedMessageParts(parts)
    const live = projectLiveMessageParts(parts)
    expect(indexes(historyEntries(completed.items))).toContain(0)
    expect(indexes(inlineEntries(completed.items))).not.toContain(0)
    expect(indexes(historyEntries(live))).toContain(0)
    expect(indexes(inlineEntries(live))).not.toContain(0)
  })
})
