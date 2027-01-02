import { describe, expect, it } from 'vitest'

import { getPartParentToolCallId } from '@renderer/components/chat/messages/tools/toolParentMetadata'
import { PartOverrides } from '@renderer/utils/message/messagePartRows'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'

import {
  buildAgentRightPaneStatus,
  buildAgentShellFlowProjection,
  buildAgentTaskInspectorModel,
  buildAgentToolFlowProjection,
  findAgentPreviewUrlCandidates,
  findAgentToolFlowMeta,
  isAgentStatusPart,
  resolveAgentTaskFlowKind,
  resolveAgentToolFlowAnchor
} from '../agentRightPaneProjection'

const message = (id: string, parts: CherryMessagePart[]): CherryUIMessage =>
  ({
    id,
    role: 'assistant',
    parts,
    metadata: {},
    createdAt: '2026-05-21T00:00:00.000Z',
    updatedAt: '2026-05-21T00:00:00.000Z'
  }) as CherryUIMessage

const toolPart = (
  toolCallId: string,
  toolName: string,
  parentToolCallId?: string,
  state = 'output-available',
  input?: unknown,
  output?: unknown
): CherryMessagePart =>
  ({
    type: 'dynamic-tool',
    toolCallId,
    toolName,
    state,
    input,
    output,
    callProviderMetadata: {
      'claude-code': {
        parentToolCallId: parentToolCallId ?? null
      }
    }
  }) as unknown as CherryMessagePart

const textPart = (text: string, parentToolCallId?: string): CherryMessagePart =>
  ({
    type: 'text',
    text,
    providerMetadata: parentToolCallId
      ? {
          'claude-code': {
            parentToolCallId
          }
        }
      : undefined
  }) as unknown as CherryMessagePart

describe('agent right pane projections', () => {
  it('keeps unfinished data-agent-plan tasks without claiming activity after their owner settles', () => {
    const parts: CherryMessagePart[] = [
      {
        type: 'data-agent-plan',
        id: 'task-plan',
        data: {
          entries: [{ id: '1', content: 'Inspect setup', status: 'in_progress', activeForm: 'Inspecting setup' }]
        }
      }
    ]
    const messages = [message('m1', parts), message('m2', [])]
    const project = (active: string[]) =>
      buildAgentRightPaneStatus(
        messages,
        { m1: parts },
        {},
        {
          activeMessageIds: new Set(active),
          liveBackgroundTaskIds: new Set(['unrelated-background-task'])
        }
      )
    expect(project(['m1']).tasks[0]).toEqual({
      id: '1',
      title: 'Inspect setup',
      status: 'in_progress',
      activeText: 'Inspecting setup'
    })
    for (const active of [[], ['m2']]) {
      const status = project(active)
      expect(status.isTaskPlanActive).toBe(false)
      expect(status.tasks).toEqual([{ id: '1', title: 'Inspect setup', status: 'pending', activeText: undefined }])
      expect(status.completedTaskCount).toBe(0)
      expect(status.totalTaskCount).toBe(1)
    }
    const resumed = buildAgentRightPaneStatus(
      [...messages, message('m3', parts)],
      { m1: parts, m3: parts },
      {},
      {
        activeMessageIds: new Set(['m3']),
        liveBackgroundTaskIds: new Set()
      }
    )
    expect(resumed.isTaskPlanActive).toBe(true)
    expect(resumed.tasks[0].status).toBe('in_progress')
  })

  describe('preview URL discovery', () => {
    it('returns the latest loopback URL reported by a shell tool', () => {
      const firstParts = [
        toolPart(
          'bash-1',
          'Bash',
          undefined,
          'output-available',
          { command: 'pnpm dev' },
          'Local: http://localhost:5173/'
        )
      ]
      const latestParts = [
        toolPart(
          'bash-2',
          'BashOutput',
          undefined,
          'output-available',
          { bash_id: 'server' },
          '\u001b[32mready\u001b[0m at http://127.0.0.1:4173/dashboard).'
        )
      ]

      expect(
        findAgentPreviewUrlCandidates([message('m1', firstParts), message('m2', latestParts)], {
          m1: firstParts,
          m2: latestParts
        })[0]
      ).toMatchObject({ type: 'url', url: 'http://127.0.0.1:4173/dashboard' })
    })

    it('normalizes wildcard hosts to a browser-reachable loopback address', () => {
      const parts = [
        toolPart(
          'task-output',
          'TaskOutput',
          undefined,
          'output-available',
          undefined,
          '<stdout>Server listening on http://0.0.0.0:8000</stdout>'
        )
      ]

      expect(findAgentPreviewUrlCandidates([message('m1', parts)], { m1: parts })).toMatchObject([
        { type: 'url', url: 'http://localhost:8000/' }
      ])
    })

    it('ignores user text, remote URLs, and URLs from unrelated tool output', () => {
      const parts = [
        textPart('Open http://localhost:3000'),
        toolPart('read-1', 'Read', undefined, 'output-available', undefined, 'http://localhost:4000'),
        toolPart('bash-1', 'Bash', undefined, 'output-available', undefined, 'Docs: https://example.com')
      ]

      expect(findAgentPreviewUrlCandidates([message('m1', parts)], { m1: parts })).toEqual([])
    })
  })

  it('builds a selected tool subtree with text and reasoning parts owned by that subtree', () => {
    const parts = [
      toolPart('root', 'Agent', undefined, 'output-available', { prompt: 'Explore the repo' }, 'Done exploring'),
      textPart('child agent text', 'root'),
      toolPart('child', 'Read', 'root'),
      {
        type: 'reasoning',
        text: 'child reasoning',
        providerMetadata: {
          'claude-code': {
            parentToolCallId: 'child'
          }
        }
      } as unknown as CherryMessagePart,
      textPart('outside')
    ]
    const messages = [message('m1', parts)]

    const projection = buildAgentToolFlowProjection(messages, { m1: parts }, 'root')

    expect(projection.selectedToolCallIds).toEqual(new Set(['root', 'child']))
    expect(projection.messages.map((item) => item.id)).toEqual(['root:agent-flow-prompt', 'root:agent-flow-assistant'])
    expect(projection.partsByMessageId['root:agent-flow-assistant']).toHaveLength(4)

    expect(getPartParentToolCallId(projection.partsByMessageId['root:agent-flow-assistant'][1])).toBeUndefined()
    expect(Object.values(projection.partsByMessageId).flat()).not.toContain(parts[0])
    expect(Object.values(projection.partsByMessageId).flat()).not.toContain(parts[4])
    expect((projection.partsByMessageId['root:agent-flow-prompt'][0] as { text?: string }).text).toBe(
      'Explore the repo'
    )
    expect((projection.partsByMessageId['root:agent-flow-assistant'][3] as { text?: string }).text).toBe(
      'Done exploring'
    )
  })

  it.each(['in_progress', 'completed', 'error', 'stopped'] as const)(
    'preserves nested task status %s across flow projection',
    (status) => {
      const started: CherryMessagePart = {
        type: 'data-agent-task-event',
        data: { event: 'started', taskId: 'nested-task', toolUseId: 'child', status: 'in_progress' }
      }
      const updated: CherryMessagePart = {
        type: 'data-agent-task-event',
        data: { event: 'notification', taskId: 'nested-task', status }
      }
      const unrelated: CherryMessagePart = {
        type: 'data-agent-task-event',
        data: { event: 'started', taskId: 'other-task', toolUseId: 'other', status: 'in_progress' }
      }
      const parts = [
        toolPart('root', 'Agent'),
        toolPart('child', 'Agent', 'root', 'output-available', {}, { status: 'async_launched' }),
        started,
        unrelated
      ]
      const projection = buildAgentToolFlowProjection(
        [message('m1', parts), message('m2', [updated])],
        { m1: parts, m2: [updated] },
        'root'
      )
      const flowParts = projection.partsByMessageId['root:agent-flow-assistant']

      expect(flowParts.filter((part) => part.type === 'data-agent-task-event')).toEqual([started, updated])
    }
  )

  it('uses a lazily resolved selected output and preserves child parts untouched', () => {
    const deferred = { $deferredToolResult: { topicId: 't1', messageId: 'm1', toolCallId: 'root' } }
    const selected = toolPart('root', 'Agent', undefined, 'output-available', { prompt: 'Explore the repo' }, deferred)
    const child = toolPart(
      'child',
      'Read',
      'root',
      'output-available',
      { file_path: '/tmp/example' },
      {
        $deferredToolResult: { topicId: 't1', messageId: 'm1', toolCallId: 'child' }
      }
    )
    const parts = [selected, child]
    const messages = [message('m1', parts)]

    const projection = buildAgentToolFlowProjection(messages, { m1: parts }, 'root', 'Loaded subagent summary')

    expect(projection.partsByMessageId['root:agent-flow-assistant']).toEqual([
      expect.objectContaining({ toolCallId: 'child' }),
      { type: 'text', text: 'Loaded subagent summary' }
    ])
  })

  it('keeps a foreground task result when its lifecycle event is present', () => {
    const selected = toolPart(
      'root',
      'Agent',
      undefined,
      'output-available',
      { prompt: 'Explore the repo' },
      'Repository review complete'
    )
    const started = {
      type: 'data-agent-task-event',
      data: {
        event: 'started',
        taskId: 'task-1',
        toolUseId: 'root',
        status: 'in_progress',
        title: 'Explore the repo'
      }
    } as unknown as CherryMessagePart
    const parts = [selected, started]

    const projection = buildAgentToolFlowProjection([message('m1', parts)], { m1: parts }, 'root')

    expect(projection.partsByMessageId['root:agent-flow-assistant']).toEqual([
      { type: 'text', text: 'Repository review complete' }
    ])
  })

  it('hides a legacy background launch receipt without borrowing task status', () => {
    const selected = toolPart(
      'root',
      'Agent',
      undefined,
      'output-available',
      { prompt: 'Explore the repo' },
      'Async agent launched successfully. Internal id: task-1; output_file: /tmp/task-1.output'
    )
    const parts = [selected, textPart('child agent text', 'root')]

    const projection = buildAgentToolFlowProjection([message('m1', parts)], { m1: parts }, 'root')
    const assistantParts = projection.partsByMessageId['root:agent-flow-assistant'] as Array<{ text?: string }>

    expect(assistantParts.map((part) => part.text).filter(Boolean)).toEqual(['child agent text'])
    expect(JSON.stringify(assistantParts)).not.toContain('Async agent launched successfully')
    expect(JSON.stringify(assistantParts)).not.toContain('/tmp/task-1.output')
  })

  it('projects canonical ACP child handoff as user message and strips parentToolCallId while suppressing redundant raw output', () => {
    const selected = {
      type: 'dynamic-tool',
      toolCallId: 'acp-delegate',
      toolName: 'Delegate research',
      state: 'output-available',
      input: { task: 'Inspect files' },
      output: [{ type: 'session', sessionId: 'child-1' }],
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            tier: 'generic',
            kind: 'delegate',
            title: 'Delegate research',
            blocks: [{ type: 'session', sessionId: 'child-1' }]
          }
        }
      }
    } as unknown as CherryMessagePart
    const handoff = {
      type: 'text',
      text: 'Inspect files',
      providerMetadata: {
        cherry: {
          parentToolCallId: 'acp-delegate',
          subagentMessage: {
            messageId: 'm-1',
            senderSessionId: 'root',
            recipientSessionId: 'child-1'
          }
        }
      }
    } as unknown as CherryMessagePart
    const childRich = {
      type: 'text',
      text: '[spec](https://example.com)',
      providerMetadata: { cherry: { parentToolCallId: 'acp-delegate' } }
    } as unknown as CherryMessagePart
    const childReply = textPart('Child findings', 'acp-delegate')
    const parts = [selected, handoff, childRich, childReply]

    const projection = buildAgentToolFlowProjection([message('m1', parts)], { m1: parts }, 'acp-delegate')
    expect(projection.messages.map((m) => ({ id: m.id, role: m.role }))).toEqual([
      { id: 'acp-delegate:agent-flow-prompt', role: 'user' },
      { id: 'acp-delegate:agent-flow-assistant', role: 'assistant' }
    ])
    expect(projection.partsByMessageId['acp-delegate:agent-flow-prompt']).toEqual([
      expect.objectContaining({ type: 'text', text: 'Inspect files' })
    ])
    const assistantParts = projection.partsByMessageId['acp-delegate:agent-flow-assistant']
    expect(assistantParts).toEqual([
      expect.objectContaining({ type: 'text', text: '[spec](https://example.com)' }),
      expect.objectContaining({ type: 'text', text: 'Child findings' })
    ])
    expect(JSON.stringify(assistantParts)).not.toContain('"sessionId":"child-1"')
  })

  it('projects canonical parent-child session messages into user/assistant turns and leaves peer messages intact', () => {
    const selected = {
      type: 'dynamic-tool',
      toolCallId: 'ext-delegate',
      toolName: 'Delegate research',
      state: 'output-available',
      input: { task: 'Canonical inspect' },
      output: [{ type: 'session', sessionId: 'child-1' }],
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            tier: 'generic',
            kind: 'delegate',
            title: 'Delegate research',
            blocks: [{ type: 'session', sessionId: 'child-1' }]
          }
        }
      }
    } as unknown as CherryMessagePart
    const handoff1 = {
      type: 'text',
      text: 'Canonical inspect',
      providerMetadata: {
        cherry: {
          parentToolCallId: 'ext-delegate',
          subagentMessage: {
            messageId: 'm-2',
            senderSessionId: 'root',
            recipientSessionId: 'child-1'
          }
        }
      }
    } as unknown as CherryMessagePart
    const childRich = {
      type: 'text',
      text: '[spec-2](https://example.com/2)',
      providerMetadata: { cherry: { parentToolCallId: 'ext-delegate' } }
    } as unknown as CherryMessagePart
    const childToParent1 = {
      type: 'text',
      text: 'Reply part 1.',
      providerMetadata: {
        cherry: {
          parentToolCallId: 'ext-delegate',
          subagentMessage: {
            messageId: 'm-3',
            senderSessionId: 'child-1',
            recipientSessionId: 'root'
          }
        }
      }
    } as unknown as CherryMessagePart
    const childToParent1Link = {
      type: 'text',
      text: '[out](https://example.com/out)',
      providerMetadata: {
        cherry: {
          parentToolCallId: 'ext-delegate',
          subagentMessage: {
            messageId: 'm-3',
            senderSessionId: 'child-1',
            recipientSessionId: 'root'
          }
        }
      }
    } as unknown as CherryMessagePart
    const handoff2 = {
      type: 'text',
      text: 'Follow-up check',
      providerMetadata: {
        cherry: {
          parentToolCallId: 'ext-delegate',
          subagentMessage: {
            messageId: 'm-4',
            senderSessionId: 'root',
            recipientSessionId: 'child-1'
          }
        }
      }
    } as unknown as CherryMessagePart
    const childToParent2 = {
      type: 'text',
      text: 'Legacy child reply',
      providerMetadata: {
        cherry: {
          parentToolCallId: 'ext-delegate',
          subagentMessage: {
            messageId: 'm-5',
            senderSessionId: 'child-1',
            recipientSessionId: 'root'
          }
        }
      }
    } as unknown as CherryMessagePart
    const peerOnly = {
      type: 'text',
      text: 'Peer note',
      providerMetadata: {
        cherry: {
          parentToolCallId: 'ext-delegate',
          subagentMessage: {
            messageId: 'm-peer',
            senderSessionId: 'child-2',
            recipientSessionId: 'child-3'
          }
        }
      }
    } as unknown as CherryMessagePart
    const parts = [
      selected,
      handoff1,
      childRich,
      childToParent1,
      childToParent1Link,
      handoff2,
      childToParent2,
      peerOnly
    ]

    const projection = buildAgentToolFlowProjection([message('m1', parts)], { m1: parts }, 'ext-delegate')
    expect(projection.messages.map((m) => ({ id: m.id, role: m.role }))).toEqual([
      { id: 'ext-delegate:agent-flow-prompt', role: 'user' },
      { id: 'ext-delegate:agent-flow-assistant', role: 'assistant' },
      { id: 'ext-delegate:agent-flow-user:1', role: 'user' },
      { id: 'ext-delegate:agent-flow-assistant:1', role: 'assistant' }
    ])
    expect(projection.partsByMessageId['ext-delegate:agent-flow-prompt']).toEqual([
      expect.objectContaining({ type: 'text', text: 'Canonical inspect' })
    ])
    expect(projection.partsByMessageId['ext-delegate:agent-flow-assistant']).toEqual([
      expect.objectContaining({ type: 'text', text: '[spec-2](https://example.com/2)' }),
      expect.objectContaining({ type: 'text', text: 'Reply part 1.' }),
      expect.objectContaining({ type: 'text', text: '[out](https://example.com/out)' })
    ])
    expect(projection.partsByMessageId['ext-delegate:agent-flow-user:1']).toEqual([
      expect.objectContaining({ type: 'text', text: 'Follow-up check' })
    ])
    expect(projection.partsByMessageId['ext-delegate:agent-flow-assistant:1']).toEqual([
      expect.objectContaining({ type: 'text', text: 'Legacy child reply' }),
      {
        type: 'text',
        text: 'Peer note',
        providerMetadata: {
          cherry: {
            subagentMessage: {
              messageId: 'm-peer',
              senderSessionId: 'child-2',
              recipientSessionId: 'child-3'
            }
          }
        }
      }
    ])
  })

  it('preserves a repeated parent follow-up turn with the same text as the initial prompt after a child reply', () => {
    const selected = {
      ...toolPart('ext-delegate', 'Task', undefined, 'output-available', { prompt: 'Canonical inspect' }, [
        { type: 'session', sessionId: 'child-1' }
      ]),
      callProviderMetadata: {
        'claude-code': { parentToolCallId: null },
        cherry: {
          canonicalTool: {
            tier: 'generic',
            kind: 'delegate',
            title: 'Delegate research',
            blocks: [{ type: 'session', sessionId: 'child-1' }]
          }
        }
      }
    } as unknown as CherryMessagePart
    const handoff1 = {
      type: 'text',
      text: 'Canonical inspect',
      providerMetadata: {
        cherry: {
          parentToolCallId: 'ext-delegate',
          subagentMessage: {
            messageId: 'm-1',
            senderSessionId: 'root',
            recipientSessionId: 'child-1'
          }
        }
      }
    } as unknown as CherryMessagePart
    const childToParent1 = {
      type: 'text',
      text: 'First child reply',
      providerMetadata: {
        cherry: {
          parentToolCallId: 'ext-delegate',
          subagentMessage: {
            messageId: 'm-2',
            senderSessionId: 'child-1',
            recipientSessionId: 'root'
          }
        }
      }
    } as unknown as CherryMessagePart
    const handoff2 = {
      type: 'text',
      text: 'Canonical inspect',
      providerMetadata: {
        cherry: {
          parentToolCallId: 'ext-delegate',
          subagentMessage: {
            messageId: 'm-3',
            senderSessionId: 'root',
            recipientSessionId: 'child-1'
          }
        }
      }
    } as unknown as CherryMessagePart
    const childToParent2 = {
      type: 'text',
      text: 'Second child reply',
      providerMetadata: {
        cherry: {
          parentToolCallId: 'ext-delegate',
          subagentMessage: {
            messageId: 'm-4',
            senderSessionId: 'child-1',
            recipientSessionId: 'root'
          }
        }
      }
    } as unknown as CherryMessagePart

    const parts = [selected, handoff1, childToParent1, handoff2, childToParent2]
    const projection = buildAgentToolFlowProjection([message('m1', parts)], { m1: parts }, 'ext-delegate')
    expect(projection.messages.map((m) => ({ id: m.id, role: m.role }))).toEqual([
      { id: 'ext-delegate:agent-flow-prompt', role: 'user' },
      { id: 'ext-delegate:agent-flow-assistant', role: 'assistant' },
      { id: 'ext-delegate:agent-flow-user:0', role: 'user' },
      { id: 'ext-delegate:agent-flow-assistant:1', role: 'assistant' }
    ])
    expect(projection.partsByMessageId['ext-delegate:agent-flow-user:0']).toEqual([
      { type: 'text', text: 'Canonical inspect' }
    ])
    expect(projection.partsByMessageId['ext-delegate:agent-flow-assistant']).toEqual([
      { type: 'text', text: 'First child reply' }
    ])
    expect(projection.partsByMessageId['ext-delegate:agent-flow-assistant:1']).toEqual([
      { type: 'text', text: 'Second child reply' }
    ])
  })

  it.each([true, false])('renders Pi child content once without its background=%s control receipt', (background) => {
    const selected = toolPart(
      'root',
      'subagent',
      undefined,
      'output-available',
      { prompt: 'Read facts' },
      {
        content: [{ type: 'text', text: 'Child report\n(id: private-child-id — continue with message_subagent)' }],
        details: { sessionId: 'private-child-id', background, outcome: background ? undefined : 'completed' }
      }
    )
    const parts = [selected, textPart('Child report', 'root')]
    const projection = buildAgentToolFlowProjection([message('m1', parts)], { m1: parts }, 'root')

    expect(projection.partsByMessageId['root:agent-flow-assistant']).toEqual([
      expect.objectContaining({ type: 'text', text: 'Child report' })
    ])
    expect(JSON.stringify(projection.messages)).not.toContain('private-child-id')
  })

  it('keeps a Pi foreground report when no child text was observed', () => {
    const parts = [
      toolPart(
        'root',
        'subagent',
        undefined,
        'output-available',
        { prompt: 'Read facts' },
        {
          content: [{ type: 'text', text: 'Child report' }],
          details: { sessionId: 'child-id', background: false, outcome: 'completed' }
        }
      )
    ]
    const projection = buildAgentToolFlowProjection([message('m1', parts)], { m1: parts }, 'root')

    expect(projection.partsByMessageId['root:agent-flow-assistant']).toEqual([{ type: 'text', text: 'Child report' }])
  })

  it('does not turn a Pi background launch receipt into an assistant reply before child output arrives', () => {
    const parts = [
      toolPart(
        'root',
        'subagent',
        undefined,
        'output-available',
        { prompt: 'Read facts' },
        {
          content: [{ type: 'text', text: 'Started private-child-id' }],
          details: { sessionId: 'private-child-id', background: true }
        }
      )
    ]
    const projection = buildAgentToolFlowProjection([message('m1', parts)], { m1: parts }, 'root')

    expect(projection.messages.map((item) => item.role)).toEqual(['user'])
    expect(JSON.stringify(projection.messages)).not.toContain('private-child-id')
  })

  it.each(['async_launched', 'remote_launched'] as const)(
    'hides a structured %s receipt without borrowing task status',
    (status) => {
      const selected = toolPart(
        'root',
        'Agent',
        undefined,
        'output-available',
        { prompt: 'Explore the repo' },
        { status, agentId: 'internal-agent-id' }
      )
      const parts = [selected, textPart('child agent text', 'root')]

      const projection = buildAgentToolFlowProjection([message('m1', parts)], { m1: parts }, 'root')
      const assistantParts = projection.partsByMessageId['root:agent-flow-assistant']

      expect(assistantParts).toEqual([expect.objectContaining({ type: 'text', text: 'child agent text' })])
      expect(JSON.stringify(assistantParts)).not.toContain('internal-agent-id')
    }
  )

  it('degrades to the selected tool prompt when child metadata is missing', () => {
    const parts = [
      toolPart('root', 'Agent', undefined, 'output-available', { prompt: 'Run the subagent' }),
      textPart('unowned child text')
    ]
    const messages = [message('m1', parts)]

    const projection = buildAgentToolFlowProjection(messages, { m1: parts }, 'root')

    expect(projection.messages.map((item) => item.id)).toEqual(['root:agent-flow-prompt'])
    expect((projection.partsByMessageId['root:agent-flow-prompt'][0] as { text?: string }).text).toBe(
      'Run the subagent'
    )
  })

  it('keeps the flow assistant pending while the selected tool subtree is streaming', () => {
    const parts = [toolPart('root', 'Agent', undefined, 'input-available', { prompt: 'Run the subagent' })]
    const messages = [message('m1', parts)]

    const projection = buildAgentToolFlowProjection(messages, { m1: parts }, 'root')
    const assistant = projection.messages.find((item) => item.role === 'assistant')

    expect(assistant?.metadata?.status).toBe('pending')
    expect(projection.partsByMessageId['root:agent-flow-assistant']).toEqual([])
  })

  it('includes live overlay parts that do not have a persisted message row yet', () => {
    const parts = [
      toolPart('root', 'Agent', undefined, 'input-available', { prompt: 'Run the subagent' }),
      toolPart('child', 'Read', 'root', 'input-streaming')
    ]

    const projection = buildAgentToolFlowProjection([], { live: parts }, 'root')

    expect(projection.selectedToolCallIds).toEqual(new Set(['root', 'child']))
    expect(projection.partsByMessageId['root:agent-flow-assistant']).toHaveLength(1)
  })

  // SDK task events describe spawned processes, not the agent's own plan, so they populate
  // `runTasks` and stay out of the plan's done/total ratio.
  it('applies persisted Claude SDK task events to run tasks, not the plan', () => {
    const parts = [
      {
        type: 'data-agent-task-event',
        data: {
          event: 'started',
          taskId: 'task-1',
          toolUseId: 'tool-use-1',
          status: 'in_progress',
          title: 'Inspect task state',
          activeText: 'Inspecting task state',
          taskType: 'subagent',
          subagentType: 'code-reviewer'
        }
      },
      {
        type: 'data-agent-task-event',
        data: {
          event: 'progress',
          taskId: 'task-1',
          status: 'in_progress',
          title: 'Inspecting task state',
          activeText: 'Reading renderer state',
          summary: 'Reviewing renderer files',
          lastToolName: 'Read',
          usage: { totalTokens: 800, toolUses: 3, durationMs: 6000 }
        }
      },
      {
        type: 'data-agent-task-event',
        data: {
          event: 'notification',
          taskId: 'task-1',
          status: 'completed',
          summary: 'Inspect task state',
          outputFile: '/tmp/task-1.md',
          usage: { totalTokens: 1200, toolUses: 4, durationMs: 9000 }
        }
      }
    ] as unknown as CherryMessagePart[]
    const messages = [message('m1', parts)]

    const status = buildAgentRightPaneStatus(messages, { m1: parts })

    expect(status.tasks).toEqual([])
    expect(status.totalTaskCount).toBe(0)
    // Fields the old shared shape could not carry now survive the projection.
    expect(status.runTasks).toEqual([
      {
        id: 'task-1',
        toolUseId: 'tool-use-1',
        title: 'Inspect task state',
        activeText: 'Reading renderer state',
        status: 'completed',
        taskType: 'subagent',
        subagentType: 'code-reviewer',
        workflowName: undefined,
        summary: 'Inspect task state',
        lastToolName: 'Read',
        outputFile: '/tmp/task-1.md',
        usage: { totalTokens: 1200, toolUses: 4, durationMs: 9000 }
      }
    ])
  })

  it('projects declared artifacts into status', () => {
    const parts = [
      toolPart('agent-1', 'Agent', undefined, 'input-available', { description: 'Inspect renderer state' }),
      toolPart('task-1', 'Task', undefined, 'output-error', { name: 'Audit tests' }),
      toolPart('artifacts-1', 'mcp__cherry-tools__report_artifacts', undefined, 'output-available', {
        artifacts: [
          { path: 'docs/report.md', description: 'Summary report' },
          { path: 'docs/report.md', description: 'Updated summary report' },
          { path: '/tmp/build/output.json' }
        ],
        summary: 'Created deliverables'
      })
    ]
    const messages = [message('m1', parts)]

    const status = buildAgentRightPaneStatus(messages, { m1: parts })

    expect(status.artifacts).toEqual([
      {
        toolCallId: 'artifacts-1',
        path: 'docs/report.md',
        name: 'report.md',
        description: 'Updated summary report'
      },
      {
        toolCallId: 'artifacts-1',
        path: '/tmp/build/output.json',
        name: 'output.json',
        description: undefined
      }
    ])
  })

  // The completion can land as a part (wake turn) while the late-event cache still holds an earlier
  // in-progress event; the cache applies last, so without the guard every projection rebuild —
  // e.g. a renderer refresh — resurrected the settled row.
  it('never resurrects a settled task from a stale late event', () => {
    const parts = [
      {
        type: 'data-agent-task-event',
        data: { event: 'started', taskId: 'bg-1', status: 'in_progress', title: 'Fetch latest', taskType: 'local_bash' }
      },
      {
        type: 'data-agent-task-event',
        data: { event: 'notification', taskId: 'bg-1', status: 'completed', summary: 'done' }
      }
    ] as unknown as CherryMessagePart[]
    const messages = [message('m1', parts)]

    const status = buildAgentRightPaneStatus(
      messages,
      { m1: parts },
      {
        'bg-1': { event: 'progress', taskId: 'bg-1', status: 'in_progress', description: 'Fetch latest' }
      }
    )

    expect(status.runTasks).toEqual([expect.objectContaining({ id: 'bg-1', status: 'completed' })])
  })

  it('reopens a settled subagent task for a resumed run while keeping its spawn anchor', () => {
    const spawnParts = [
      {
        type: 'data-agent-task-event',
        data: {
          event: 'started',
          taskId: 'agent-1',
          toolUseId: 'spawn-1',
          runId: 'run-1',
          status: 'in_progress',
          title: 'Inspect renderer',
          taskType: 'local_agent'
        }
      },
      {
        type: 'data-agent-task-event',
        data: {
          event: 'notification',
          taskId: 'agent-1',
          toolUseId: 'spawn-1',
          runId: 'run-1',
          status: 'completed'
        }
      }
    ] as unknown as CherryMessagePart[]
    const resumedParts = [
      {
        type: 'data-agent-task-event',
        data: {
          event: 'started',
          taskId: 'agent-1',
          toolUseId: 'continue-1',
          runId: 'run-2',
          status: 'in_progress',
          title: 'Resuming agent a6c7068',
          taskType: 'local_agent'
        }
      }
    ] as unknown as CherryMessagePart[]
    const messages = [message('m1', spawnParts), message('m2', resumedParts)]

    const status = buildAgentRightPaneStatus(
      messages,
      { m1: spawnParts, m2: resumedParts },
      {
        'agent-1': {
          event: 'started',
          taskId: 'agent-1',
          toolUseId: 'continue-1',
          runId: 'run-2',
          status: 'in_progress'
        }
      }
    )

    expect(status.runTasks).toEqual([
      expect.objectContaining({
        id: 'agent-1',
        toolUseId: 'spawn-1',
        title: 'Inspect renderer',
        status: 'in_progress'
      })
    ])
  })

  it('reopens a resumed task from its new trigger when historical parts have no run id', () => {
    const spawnParts = [
      {
        type: 'data-agent-task-event',
        data: {
          event: 'started',
          taskId: 'agent-1',
          toolUseId: 'spawn-1',
          status: 'in_progress',
          title: 'Inspect renderer',
          taskType: 'local_agent'
        }
      },
      {
        type: 'data-agent-task-event',
        data: { event: 'notification', taskId: 'agent-1', toolUseId: 'spawn-1', status: 'completed' }
      }
    ] as unknown as CherryMessagePart[]
    const resumedParts = [
      {
        type: 'data-agent-task-event',
        data: {
          event: 'started',
          taskId: 'agent-1',
          toolUseId: 'continue-1',
          status: 'in_progress'
        }
      }
    ] as unknown as CherryMessagePart[]

    const status = buildAgentRightPaneStatus([message('m1', spawnParts), message('m2', resumedParts)], {
      m1: spawnParts,
      m2: resumedParts
    })

    expect(status.runTasks).toEqual([
      expect.objectContaining({ id: 'agent-1', toolUseId: 'spawn-1', status: 'in_progress' })
    ])
  })

  it('does not resurrect a settled run from a stale cache frame carrying the current trigger id', () => {
    const spawnParts = [
      {
        type: 'data-agent-task-event',
        data: {
          event: 'started',
          taskId: 'agent-1',
          toolUseId: 'spawn-1',
          runId: 'run-1',
          status: 'in_progress',
          title: 'Inspect renderer',
          taskType: 'local_agent'
        }
      },
      {
        type: 'data-agent-task-event',
        data: {
          event: 'notification',
          taskId: 'agent-1',
          toolUseId: 'spawn-1',
          runId: 'run-1',
          status: 'completed'
        }
      }
    ] as unknown as CherryMessagePart[]
    const resumedParts = [
      {
        type: 'data-agent-task-event',
        data: {
          event: 'started',
          taskId: 'agent-1',
          toolUseId: 'continue-1',
          runId: 'run-2',
          status: 'in_progress',
          taskType: 'local_agent'
        }
      },
      {
        type: 'data-agent-task-event',
        data: {
          event: 'notification',
          taskId: 'agent-1',
          toolUseId: 'continue-1',
          runId: 'run-2',
          status: 'completed'
        }
      }
    ] as unknown as CherryMessagePart[]

    const status = buildAgentRightPaneStatus(
      [message('m1', spawnParts), message('m2', resumedParts)],
      { m1: spawnParts, m2: resumedParts },
      {
        'agent-1': {
          event: 'progress',
          taskId: 'agent-1',
          toolUseId: 'continue-1',
          runId: 'run-2',
          status: 'in_progress'
        }
      }
    )

    expect(status.runTasks).toEqual([
      expect.objectContaining({ id: 'agent-1', toolUseId: 'spawn-1', status: 'completed' })
    ])
  })

  it('ignores a late frame from an older run', () => {
    const parts = [
      {
        type: 'data-agent-task-event',
        data: {
          event: 'started',
          taskId: 'agent-1',
          toolUseId: 'continue-1',
          runId: 'run-2',
          status: 'in_progress',
          title: 'Inspect renderer',
          taskType: 'local_agent'
        }
      }
    ] as unknown as CherryMessagePart[]

    const status = buildAgentRightPaneStatus(
      [message('m1', parts)],
      { m1: parts },
      {
        'agent-1': {
          event: 'notification',
          taskId: 'agent-1',
          toolUseId: 'spawn-1',
          runId: 'run-1',
          status: 'completed'
        }
      }
    )

    expect(status.runTasks).toEqual([
      expect.objectContaining({ id: 'agent-1', toolUseId: 'continue-1', status: 'in_progress' })
    ])
  })

  it('keeps a stopped task terminal when liveness no longer reports it', () => {
    const parts = [
      {
        type: 'data-agent-task-event',
        data: { event: 'started', taskId: 'bg-1', status: 'in_progress', title: 'Fetch latest' }
      },
      {
        type: 'data-agent-task-event',
        data: { event: 'notification', taskId: 'bg-1', status: 'stopped', summary: 'stopped by user' }
      }
    ] as unknown as CherryMessagePart[]

    const status = buildAgentRightPaneStatus(
      [message('m1', parts)],
      { m1: parts },
      {},
      { activeMessageIds: new Set(), liveBackgroundTaskIds: new Set() }
    )

    expect(status.runTasks).toEqual([expect.objectContaining({ id: 'bg-1', status: 'stopped' })])
  })

  // A background task's completion arrives after its turn closed, so it never becomes a part.
  // Without merging it the row would stay running for the rest of the session.
  it('settles a run task from lifecycle that arrived after its turn closed', () => {
    const parts = [
      {
        type: 'data-agent-task-event',
        data: { event: 'started', taskId: 'bg-1', status: 'in_progress', title: 'sleep 300', taskType: 'local_bash' }
      }
    ] as unknown as CherryMessagePart[]
    const messages = [message('m1', parts)]

    const running = buildAgentRightPaneStatus(messages, { m1: parts })
    expect(running.runTasks).toEqual([expect.objectContaining({ id: 'bg-1', status: 'in_progress' })])

    const settled = buildAgentRightPaneStatus(
      messages,
      { m1: parts },
      {
        'bg-1': {
          event: 'notification',
          taskId: 'bg-1',
          status: 'completed',
          summary: 'slept',
          outputFile: '/tmp/bg-1.md'
        }
      }
    )

    // Merged by task id onto the part-derived row, keeping what only the parts knew.
    expect(settled.runTasks).toEqual([
      expect.objectContaining({
        id: 'bg-1',
        status: 'completed',
        taskType: 'local_bash',
        outputFile: '/tmp/bg-1.md'
      })
    ])
  })

  // An interrupted turn kills its subagents without a completion event, so the persisted parts end
  // at in_progress forever. Liveness — not the events — decides whether a row still spins.
  it('stops a run task the session is no longer running', () => {
    const parts = [
      {
        type: 'data-agent-task-event',
        data: { event: 'started', taskId: 'agent-1', status: 'in_progress', title: 'Review', taskType: 'local_agent' }
      },
      {
        type: 'data-agent-task-event',
        data: { event: 'progress', taskId: 'agent-1', status: 'in_progress', description: 'Reading files' }
      }
    ] as unknown as CherryMessagePart[]
    const messages = [message('m1', parts)]

    const live = buildAgentRightPaneStatus(
      messages,
      { m1: parts },
      {},
      { activeMessageIds: new Set(['m1']), liveBackgroundTaskIds: new Set() }
    )
    expect(live.runTasks).toEqual([expect.objectContaining({ id: 'agent-1', status: 'in_progress' })])

    const backgrounded = buildAgentRightPaneStatus(
      messages,
      { m1: parts },
      {},
      { activeMessageIds: new Set(), liveBackgroundTaskIds: new Set(['agent-1']) }
    )
    expect(backgrounded.runTasks).toEqual([expect.objectContaining({ id: 'agent-1', status: 'in_progress' })])

    const stale = buildAgentRightPaneStatus(
      messages,
      { m1: parts },
      {},
      { activeMessageIds: new Set(), liveBackgroundTaskIds: new Set() }
    )
    expect(stale.runTasks).toEqual([
      expect.objectContaining({ id: 'agent-1', status: 'pending', activeText: undefined })
    ])
  })

  it('does not resurrect a historical run when an unrelated later turn starts', () => {
    const historicalParts = [
      {
        type: 'data-agent-task-event',
        data: {
          event: 'started',
          taskId: 'agent-1',
          status: 'in_progress',
          title: 'Historical review',
          taskType: 'subagent'
        }
      }
    ] as unknown as CherryMessagePart[]
    const currentParts = [textPart('new turn')]
    const messages = [message('historical', historicalParts), message('current', currentParts)]

    const status = buildAgentRightPaneStatus(
      messages,
      { historical: historicalParts, current: currentParts },
      {},
      { activeMessageIds: new Set(['current']), liveBackgroundTaskIds: new Set() }
    )

    expect(status.runTasks).toEqual([
      expect.objectContaining({ id: 'agent-1', status: 'pending', activeText: undefined })
    ])
  })

  it('propagates canStop capability flag onto projected runTasks', () => {
    const parts = [
      {
        type: 'data-agent-task-event',
        data: { event: 'started', taskId: 'c-no', status: 'in_progress', title: 'No stop', canStop: false }
      },
      {
        type: 'data-agent-task-event',
        data: { event: 'started', taskId: 'c-yes', status: 'in_progress', title: 'Can stop', canStop: true }
      }
    ] as unknown as CherryMessagePart[]
    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })
    expect(status.runTasks).toEqual([
      expect.objectContaining({ id: 'c-no', canStop: false }),
      expect.objectContaining({ id: 'c-yes', canStop: true })
    ])
  })

  it('projects clickable detached subagent flows when only task events and parented child parts exist', () => {
    const parts = [
      {
        type: 'data-agent-task-event',
        data: {
          event: 'started',
          taskId: 'child-arch-1',
          toolUseId: 'call_spawn_1',
          taskType: 'subagent',
          subagentType: 'gpt-6.2-sol',
          title: 'architecture',
          status: 'in_progress'
        }
      },
      {
        type: 'text',
        text: 'Inspect main/renderer layout',
        providerMetadata: {
          cherry: {
            parentToolCallId: 'call_spawn_1',
            subagentMessage: {
              messageId: 'child-user-1',
              senderSessionId: 'root-thread',
              recipientSessionId: 'child-arch-1'
            }
          }
        }
      },
      {
        ...toolPart('child-cmd-1', 'commandExecution', 'call_spawn_1', 'output-available', { command: 'ls src/main' }),
        callProviderMetadata: {
          'claude-code': { parentToolCallId: 'call_spawn_1' },
          cherry: {
            canonicalTool: {
              tier: 'core',
              kind: 'execute',
              title: 'ls src/main',
              command: 'ls src/main',
              status: 'completed'
            }
          }
        }
      } as unknown as CherryMessagePart,
      {
        type: 'text',
        text: 'Main process lives under src/main.',
        providerMetadata: { cherry: { parentToolCallId: 'call_spawn_1' } }
      }
    ] as unknown as CherryMessagePart[]

    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })
    expect(status.runTasks).toEqual([
      expect.objectContaining({
        id: 'child-arch-1',
        toolUseId: 'call_spawn_1',
        title: 'architecture',
        subagentType: 'gpt-6.2-sol',
        activeText: undefined,
        status: 'in_progress'
      })
    ])

    const flow = buildAgentToolFlowProjection([message('m1', parts)], { m1: parts }, 'call_spawn_1')
    expect(flow.messages.map((item) => item.role)).toEqual(['user', 'assistant'])
    expect(flow.partsByMessageId['call_spawn_1:agent-flow-prompt']).toEqual([
      { type: 'text', text: 'Inspect main/renderer layout' }
    ])
    expect(flow.partsByMessageId['call_spawn_1:agent-flow-assistant']).toHaveLength(2)
  })

  it('collects canonical subagent sessionId and suppresses duplicate output receipt when child parts exist', () => {
    const selected = {
      type: 'dynamic-tool',
      toolCallId: 'kimi-delegate',
      toolName: 'Tool',
      state: 'output-available',
      input: { prompt: 'Check module A' },
      output: [{ type: 'content', content: { type: 'text', text: 'Summary receipt' } }],
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'subagent',
            rawName: 'Agent',
            title: 'Inspect module A',
            description: 'Inspect module A',
            prompt: 'Check module A',
            model: 'kimi-code/k3',
            sessionId: 'kimi-session:agent-0'
          }
        }
      }
    } as unknown as CherryMessagePart
    const handoff = {
      type: 'text',
      text: 'Check module A',
      providerMetadata: {
        cherry: {
          parentToolCallId: 'kimi-delegate',
          subagentMessage: {
            messageId: 'm-1',
            senderSessionId: 'kimi-session',
            recipientSessionId: 'kimi-session:agent-0'
          }
        }
      }
    } as unknown as CherryMessagePart
    const childReply = {
      type: 'text',
      text: 'Module A analysis complete.',
      providerMetadata: {
        cherry: {
          parentToolCallId: 'kimi-delegate',
          subagentMessage: {
            messageId: 'm-2',
            senderSessionId: 'kimi-session:agent-0',
            recipientSessionId: 'kimi-session'
          }
        }
      }
    } as unknown as CherryMessagePart

    const parts = [selected, handoff, childReply]
    const flow = buildAgentToolFlowProjection([message('m1', parts)], { m1: parts }, 'kimi-delegate')
    expect(flow.selectedTool?.title).toBe('Inspect module A')
    expect(flow.messages.map((item) => item.role)).toEqual(['user', 'assistant'])
    expect(flow.partsByMessageId['kimi-delegate:agent-flow-assistant']).toEqual([
      { type: 'text', text: 'Module A analysis complete.' }
    ])
  })

  it('resolves child flow parts from subagent_control.targetIds when inspecting a subagent control call', () => {
    const selected = {
      type: 'dynamic-tool',
      toolCallId: 'ctrl-1',
      toolName: 'SendMessage',
      state: 'output-available',
      input: { to: 'worker-1', message: 'Check tests' },
      output: { delivered: true },
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'subagent_control',
            rawName: 'SendMessage',
            action: 'message',
            targetIds: ['worker-1'],
            targetLabel: 'worker-1',
            message: 'Check tests'
          }
        }
      }
    } as unknown as CherryMessagePart
    const childReply = {
      type: 'text',
      text: 'All checks passed.',
      providerMetadata: {
        cherry: {
          parentToolCallId: 'ctrl-1',
          subagentMessage: {
            messageId: 'm-child-1',
            senderSessionId: 'worker-1',
            recipientSessionId: 'root'
          }
        }
      }
    } as unknown as CherryMessagePart

    const parts = [selected, childReply]
    const flow = buildAgentToolFlowProjection([message('m1', parts)], { m1: parts }, 'ctrl-1')
    expect(flow.messages.map((item) => item.role)).toEqual(['assistant'])
    expect(flow.partsByMessageId['ctrl-1:agent-flow-assistant']).toContainEqual({
      type: 'text',
      text: 'All checks passed.'
    })
  })

  it('projects absorbed subagent_control message follow-ups into the spawned subagent flow timeline', () => {
    const selected = {
      type: 'dynamic-tool',
      toolCallId: 'spawn-1',
      toolName: 'Agent',
      state: 'output-available',
      input: { description: 'Inspect UI', prompt: 'Initial check' },
      output: { sessionId: 'worker-1' },
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'subagent',
            rawName: 'Agent',
            title: 'Inspect UI',
            prompt: 'Initial check',
            sessionId: 'worker-1'
          }
        }
      }
    } as unknown as CherryMessagePart
    const initialReply = {
      type: 'text',
      text: 'Initial report done.',
      providerMetadata: {
        cherry: {
          parentToolCallId: 'spawn-1'
        }
      }
    } as unknown as CherryMessagePart
    const followUpMessage = {
      type: 'dynamic-tool',
      toolCallId: 'ctrl-msg-1',
      toolName: 'SendMessage',
      state: 'output-available',
      input: { to: 'worker-1', message: 'Now verify dark mode tokens.' },
      output: { delivered: true },
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'subagent_control',
            rawName: 'SendMessage',
            action: 'message',
            targetIds: ['worker-1'],
            message: 'Now verify dark mode tokens.'
          }
        }
      }
    } as unknown as CherryMessagePart

    const parts = [selected, initialReply, followUpMessage]
    const flow = buildAgentToolFlowProjection([message('m1', parts)], { m1: parts }, 'spawn-1')
    expect(flow.messages.map((item) => item.role)).toEqual(['user', 'assistant', 'user'])
    expect(flow.messages[0].parts).toEqual([{ type: 'text', text: 'Initial check' }])
    expect(flow.messages[1].parts).toEqual([{ type: 'text', text: 'Initial report done.' }])
    expect(flow.messages[2].parts).toEqual([{ type: 'text', text: 'Now verify dark mode tokens.' }])
  })

  it('filters status parts to data-agent-plan, data-agent-task-event, and report_artifacts only', () => {
    expect(
      isAgentStatusPart({
        type: 'data-agent-plan',
        id: 'plan-1',
        data: { entries: [{ content: 'Audit code', priority: 'medium', status: 'in_progress' }] }
      })
    ).toBe(true)
    expect(
      isAgentStatusPart({
        type: 'data-agent-task-event',
        data: { event: 'started', taskId: 'run-1', status: 'in_progress' }
      })
    ).toBe(true)
    expect(isAgentStatusPart(toolPart('artifacts-1', 'mcp__cherry-tools__report_artifacts'))).toBe(true)

    for (const ignored of ['TodoWrite', 'todo_write', 'TaskCreate', 'TaskUpdate', 'TaskList']) {
      expect(isAgentStatusPart(toolPart(`ignored-${ignored}`, ignored))).toBe(false)
    }
  })

  it('projects data-agent-plan entries, activeForm, error status, removals, markdown separation, child isolation, and runTask collision filtering', () => {
    const planPart: CherryMessagePart = {
      type: 'data-agent-plan',
      id: 'plan-1',
      data: {
        entries: [
          { id: '1', content: 'Read runtime logs', status: 'completed' },
          { id: '2', content: 'Fix projection', status: 'in_progress', activeForm: 'Fixing projection' },
          { id: '3', content: 'Escalate blocker', status: 'error' },
          { id: 'run-1', content: 'Collision with spawned run', status: 'in_progress' }
        ]
      }
    }
    const markdownPart: CherryMessagePart = {
      type: 'data-agent-plan',
      id: 'plan-md',
      data: { markdown: { content: '## Architecture plan', path: '/tmp/plan.md' } }
    }
    const childPlanPart = {
      type: 'data-agent-plan',
      id: 'child-plan',
      data: { entries: [{ content: 'Child task', status: 'in_progress' }] },
      providerMetadata: { cherry: { parentToolCallId: 'spawn-1' } }
    } as unknown as CherryMessagePart
    const runTaskPart: CherryMessagePart = {
      type: 'data-agent-task-event',
      data: { event: 'started', taskId: 'run-1', title: 'Worker run', status: 'in_progress' }
    }
    const rawTodoTool = toolPart('raw-todo', 'TodoWrite', undefined, 'output-available', {
      todos: [{ content: 'Unprojected raw tool must be ignored', status: 'in_progress' }]
    })

    const active = buildAgentRightPaneStatus(
      [message('m1', [planPart, markdownPart, childPlanPart, runTaskPart, rawTodoTool])],
      { m1: [planPart, markdownPart, childPlanPart, runTaskPart, rawTodoTool] },
      {},
      { activeMessageIds: new Set(['m1']), liveBackgroundTaskIds: new Set() }
    )
    expect(active.isTaskPlanActive).toBe(true)
    expect(active.tasks).toEqual([
      { id: '1', title: 'Read runtime logs', status: 'completed' },
      { id: '2', title: 'Fix projection', status: 'in_progress', activeText: 'Fixing projection' },
      { id: '3', title: 'Escalate blocker', status: 'error' }
    ])
    expect(active.completedTaskCount).toBe(1)
    expect(active.totalTaskCount).toBe(3)

    const settled = buildAgentRightPaneStatus(
      [message('m1', [planPart])],
      { m1: [planPart] },
      {},
      { activeMessageIds: new Set(), liveBackgroundTaskIds: new Set() }
    )
    expect(settled.isTaskPlanActive).toBe(false)
    expect(settled.tasks[1]).toEqual({
      id: '2',
      title: 'Fix projection',
      status: 'pending',
      activeText: undefined
    })

    const mismatchedRemoval: CherryMessagePart = {
      type: 'data-agent-plan',
      id: 'other-plan',
      data: { removed: true }
    }
    const preserved = buildAgentRightPaneStatus([message('m1', [planPart, mismatchedRemoval])], {
      m1: [planPart, mismatchedRemoval]
    })
    expect(preserved.tasks).toHaveLength(4)

    const matchingRemoval: CherryMessagePart = {
      type: 'data-agent-plan',
      id: 'plan-1',
      data: { removed: true }
    }
    const clearedByRemove = buildAgentRightPaneStatus([message('m1', [planPart, matchingRemoval])], {
      m1: [planPart, matchingRemoval]
    })
    expect(clearedByRemove.tasks).toEqual([])

    const emptyEntries: CherryMessagePart = {
      type: 'data-agent-plan',
      id: 'plan-1',
      data: { entries: [] }
    }
    const clearedByEmpty = buildAgentRightPaneStatus([message('m1', [planPart, emptyEntries])], {
      m1: [planPart, emptyEntries]
    })
    expect(clearedByEmpty.tasks).toEqual([])
  })
})

it('keeps the earlier plan when a later optimistic slot rolls back', () => {
  const first: CherryMessagePart[] = [
    { type: 'data-agent-plan', id: 'task-plan', data: { entries: [{ content: 'Step 1', status: 'pending' }] } }
  ]
  const second: CherryMessagePart[] = [{ type: 'data-agent-plan', id: 'task-plan', data: {} }]
  const status = buildAgentRightPaneStatus([message('first', first), message('second', second)], { first, second })
  expect(status.tasks).toMatchObject([{ title: 'Step 1' }])
})

describe('findAgentToolFlowMeta', () => {
  it('extracts subagent identity from canonical and raw tool inputs', () => {
    const subagentPart = {
      type: 'dynamic-tool',
      toolCallId: 'spawn-1',
      toolName: 'Agent',
      state: 'output-available',
      input: { agent_id: 'agent-reviewer', subagent_type: 'fallback-role' },
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'subagent',
            rawName: 'Agent',
            subagentType: 'Code Reviewer'
          }
        }
      }
    } as unknown as CherryMessagePart

    expect(findAgentToolFlowMeta([message('m1', [subagentPart])], { m1: [subagentPart] }, 'spawn-1')).toEqual({
      agentId: 'agent-reviewer',
      role: 'Code Reviewer'
    })
  })

  it('flags shell tool calls so background shell flows do not use a subagent avatar', () => {
    const shellPart = toolPart('shell-1', 'Bash', undefined, 'output-available', { command: 'pnpm test' })
    const runCommandPart = toolPart('shell-2', 'run_command', undefined, 'input-available', {
      CommandLine: 'pnpm dev'
    })
    expect(findAgentToolFlowMeta([message('m1', [shellPart])], { m1: [shellPart] }, 'shell-1')).toEqual({
      agentId: undefined,
      role: undefined,
      isShell: true
    })
    expect(findAgentToolFlowMeta([message('m1', [runCommandPart])], { m1: [runCommandPart] }, 'shell-2')).toEqual({
      agentId: undefined,
      role: undefined,
      isShell: true
    })
    expect(findAgentToolFlowMeta([message('m1', [shellPart])], { m1: [shellPart] }, 'missing')).toEqual({})
  })

  it('hits live PartOverrides without reading historical parts', () => {
    const guardedHistoryPart = Object.defineProperty({}, 'type', {
      get() {
        throw new Error('should not inspect historical parts when live override matches')
      }
    }) as unknown as CherryMessagePart
    const liveSubagentPart = {
      type: 'dynamic-tool',
      toolCallId: 'spawn-live',
      toolName: 'Agent',
      state: 'input-available',
      input: { agent_id: 'agent-live' }
    } as unknown as CherryMessagePart
    const rows = new PartOverrides({ m1: [guardedHistoryPart] }, new Map([['m2', [liveSubagentPart]]]))

    expect(findAgentToolFlowMeta([message('m1', [guardedHistoryPart]), message('m2', [])], rows, 'spawn-live')).toEqual(
      {
        agentId: 'agent-live',
        role: undefined
      }
    )
  })
})

describe('resolveAgentTaskFlowKind', () => {
  it('maps runtime task types to the closed inspector kind union', () => {
    expect(resolveAgentTaskFlowKind('local_bash')).toBe('shell')
    expect(resolveAgentTaskFlowKind('shell')).toBe('shell')
    expect(resolveAgentTaskFlowKind('local_workflow')).toBe('workflow')
    expect(resolveAgentTaskFlowKind('subagent')).toBe('subagent')
    expect(resolveAgentTaskFlowKind('local_agent')).toBe('subagent')
    expect(resolveAgentTaskFlowKind('unknown_custom')).toBeUndefined()
    expect(resolveAgentTaskFlowKind(undefined)).toBeUndefined()
  })
})

describe('buildAgentShellFlowProjection', () => {
  it('projects a running ACP run_command without output as in_progress with command and cwd', () => {
    const part = toolPart('cmd-1', 'run_command', undefined, 'input-available', {
      CommandLine: 'PATH="/opt/node/bin:$PATH" pnpm test',
      Cwd: '/workspace/app'
    })

    expect(buildAgentShellFlowProjection([message('m1', [part])], { m1: [part] }, 'cmd-1')).toEqual({
      command: 'PATH="/opt/node/bin:$PATH" pnpm test',
      cwd: '/workspace/app',
      outputSource: { type: 'none' },
      status: 'in_progress'
    })
  })

  it('prefers live canonical terminal output and metadata while the shell command is running', () => {
    const part = {
      type: 'dynamic-tool',
      toolCallId: 'cmd-live',
      toolName: 'run_command',
      state: 'input-available',
      input: { CommandLine: 'pnpm dev' },
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'shell',
            command: 'pnpm dev',
            cwd: '/workspace',
            terminal: {
              output: '  ready on http://localhost:3000\n',
              truncated: true
            }
          }
        }
      }
    } as unknown as CherryMessagePart

    expect(buildAgentShellFlowProjection([message('m1', [part])], { m1: [part] }, 'cmd-live')).toEqual({
      command: 'pnpm dev',
      cwd: '/workspace',
      outputSource: {
        type: 'inline-stream',
        text: '  ready on http://localhost:3000\n',
        truncated: true
      },
      status: 'in_progress',
      truncated: true
    })
  })

  it('keeps a background-promoted shell in_progress and omits raw backgroundTaskId launch receipts', () => {
    const part = toolPart(
      'cmd-bg',
      'Bash',
      undefined,
      'output-available',
      { command: 'sleep 300', description: 'Wait in background' },
      { backgroundTaskId: 'task-bg-1' }
    )

    expect(
      buildAgentShellFlowProjection([message('m1', [part])], { m1: [part] }, 'cmd-bg', undefined, {
        id: 'task-bg-1',
        toolUseId: 'cmd-bg',
        title: 'sleep 300',
        status: 'in_progress',
        taskType: 'local_bash'
      })
    ).toEqual({
      command: 'sleep 300',
      description: 'Wait in background',
      outputSource: { type: 'none' },
      status: 'in_progress'
    })
  })

  it('tracks unresolved deferred shell tool outputs as deferred-result instead of stringifying refs', () => {
    const ref = { topicId: 'topic-1', messageId: 'm1', toolCallId: 'cmd-def' }
    const part = toolPart(
      'cmd-def',
      'Bash',
      undefined,
      'output-available',
      { command: 'cat large.log' },
      { $deferredToolResult: ref }
    )

    expect(buildAgentShellFlowProjection([message('m1', [part])], { m1: [part] }, 'cmd-def')).toEqual({
      command: 'cat large.log',
      outputSource: { type: 'deferred-result', ref },
      status: 'completed'
    })

    expect(
      buildAgentShellFlowProjection([message('m1', [part])], { m1: [part] }, 'cmd-def', { stdout: 'resolved lines' })
    ).toEqual({
      command: 'cat large.log',
      outputSource: { type: 'inline-stream', text: 'resolved lines' },
      status: 'completed'
    })
  })

  it('projects stdout, stderr, exit code, and duration on completed shell tasks', () => {
    const part = toolPart(
      'cmd-done',
      'Bash',
      undefined,
      'output-available',
      { command: 'pnpm lint' },
      { stdout: 'ok', stderr: '1 warning', exitCode: 0 }
    )

    expect(
      buildAgentShellFlowProjection([message('m1', [part])], { m1: [part] }, 'cmd-done', undefined, {
        id: 'task-done',
        toolUseId: 'cmd-done',
        title: 'pnpm lint',
        status: 'completed',
        taskType: 'local_bash',
        usage: { durationMs: 4200 }
      })
    ).toEqual({
      command: 'pnpm lint',
      outputSource: { type: 'inline-stream', text: 'ok\n1 warning' },
      status: 'completed',
      exitCode: 0,
      durationMs: 4200
    })
  })

  it('projects errorText and stopped status cleanly', () => {
    const failedPart = {
      type: 'dynamic-tool',
      toolCallId: 'cmd-err',
      toolName: 'Bash',
      state: 'output-error',
      input: { command: 'false' },
      errorText: 'Command exited with code 1'
    } as unknown as CherryMessagePart

    expect(buildAgentShellFlowProjection([message('m1', [failedPart])], { m1: [failedPart] }, 'cmd-err')).toEqual({
      command: 'false',
      outputSource: { type: 'none' },
      errorText: 'Command exited with code 1',
      status: 'error'
    })

    const stoppedPart = toolPart('cmd-stop', 'Bash', undefined, 'input-available', { command: 'tail -f log' })
    expect(
      buildAgentShellFlowProjection([message('m1', [stoppedPart])], { m1: [stoppedPart] }, 'cmd-stop', undefined, {
        id: 'task-stop',
        toolUseId: 'cmd-stop',
        title: 'tail -f log',
        status: 'stopped',
        taskType: 'local_bash'
      })
    ).toEqual({
      command: 'tail -f log',
      outputSource: { type: 'none' },
      status: 'stopped'
    })
  })
})

describe('resolveAgentToolFlowAnchor', () => {
  const subagentPart = (
    toolCallId: string,
    overrides: {
      title?: string
      sessionId?: string
      input?: Record<string, unknown>
      resume?: string
    } = {}
  ) =>
    ({
      type: 'dynamic-tool',
      toolCallId,
      toolName: 'Agent',
      state: 'output-available',
      input: {
        description: overrides.title,
        ...(overrides.resume && { resume: overrides.resume }),
        ...overrides.input
      },
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'subagent',
            rawName: 'Agent',
            ...(overrides.title && { description: overrides.title }),
            ...(overrides.sessionId && { sessionId: overrides.sessionId })
          }
        }
      }
    }) as unknown as CherryMessagePart

  it('resolves a continuation control call to the original spawn tool call', () => {
    const spawnPart = subagentPart('spawn-1', { title: 'Inspect renderer', sessionId: 'agent-1' })
    const sendMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'send-1',
      toolName: 'SendMessage',
      state: 'output-available',
      input: { to: 'agent-1', message: 'Continue' },
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'subagent_control',
            rawName: 'SendMessage',
            action: 'message',
            targetIds: ['agent-1'],
            targetLabel: 'agent-1'
          }
        }
      }
    } as unknown as CherryMessagePart
    const spawnEvent = {
      type: 'data-agent-task-event',
      data: {
        event: 'started',
        taskId: 'agent-1',
        toolUseId: 'spawn-1',
        runId: 'run-1',
        status: 'in_progress',
        title: 'Inspect renderer',
        taskType: 'local_agent'
      }
    } as unknown as CherryMessagePart
    const resumedEvent = {
      type: 'data-agent-task-event',
      data: {
        event: 'started',
        taskId: 'agent-1',
        toolUseId: 'send-1',
        runId: 'run-2',
        status: 'in_progress',
        title: 'Resuming agent',
        taskType: 'local_agent'
      }
    } as unknown as CherryMessagePart
    const messages = [message('m1', [spawnPart, spawnEvent]), message('m2', [sendMessagePart, resumedEvent])]
    const parts = { m1: [spawnPart, spawnEvent], m2: [sendMessagePart, resumedEvent] }

    expect(resolveAgentToolFlowAnchor(messages, parts, { toolCallId: 'send-1', taskId: 'agent-1' })).toMatchObject({
      toolCallId: 'spawn-1',
      taskId: 'agent-1',
      title: 'Inspect renderer'
    })
    expect(resolveAgentToolFlowAnchor(messages, parts, { toolCallId: 'send-1' })).toMatchObject({
      toolCallId: 'spawn-1',
      taskId: 'agent-1'
    })
    expect(resolveAgentToolFlowAnchor(messages, parts, { toolCallId: 'spawn-1' }).toolCallId).toBe('spawn-1')
    expect(resolveAgentToolFlowAnchor(messages, parts, { toolCallId: 'unknown-1' })).toEqual({
      toolCallId: 'unknown-1'
    })
  })

  it('does not take an Agent resume call as the spawn anchor', () => {
    const spawnPart = subagentPart('spawn-1', { title: 'Inspect renderer' })
    const resumePart = subagentPart('resume-1', { title: 'Inspect renderer again', resume: 'agent-1' })
    const spawnEvent = {
      type: 'data-agent-task-event',
      data: {
        event: 'started',
        taskId: 'agent-1',
        toolUseId: 'spawn-1',
        runId: 'run-1',
        status: 'in_progress',
        title: 'Inspect renderer',
        taskType: 'local_agent'
      }
    } as unknown as CherryMessagePart
    const resumedEvent = {
      type: 'data-agent-task-event',
      data: {
        event: 'started',
        taskId: 'agent-1',
        toolUseId: 'resume-1',
        runId: 'run-2',
        status: 'in_progress',
        taskType: 'local_agent'
      }
    } as unknown as CherryMessagePart
    const messages = [message('m1', [spawnPart, spawnEvent]), message('m2', [resumePart, resumedEvent])]
    const parts = { m1: [spawnPart, spawnEvent], m2: [resumePart, resumedEvent] }

    expect(resolveAgentToolFlowAnchor(messages, parts, { toolCallId: 'resume-1', taskId: 'agent-1' })).toMatchObject({
      toolCallId: 'spawn-1',
      taskId: 'agent-1',
      title: 'Inspect renderer'
    })
  })
})

describe('buildAgentTaskInspectorModel', () => {
  it('builds distinct discriminated models for shell, workflow, and subagent tabs', () => {
    const shellPart = toolPart('cmd-1', 'run_command', undefined, 'input-available', { CommandLine: 'pnpm build' })
    const shellModel = buildAgentTaskInspectorModel({
      tab: { toolCallId: 'cmd-1', title: 'pnpm build', flowKind: 'shell', status: 'in_progress' },
      messages: [message('m1', [shellPart])],
      partsByMessageId: { m1: [shellPart] },
      liveBackgroundTaskId: 'bg-shell-1'
    })
    expect(shellModel).toMatchObject({
      kind: 'shell',
      toolCallId: 'cmd-1',
      taskId: 'bg-shell-1',
      command: 'pnpm build',
      status: 'in_progress',
      outputSource: { type: 'none' }
    })

    const workflowModel = buildAgentTaskInspectorModel({
      tab: { toolCallId: 'wf-1', title: 'Audit', flowKind: 'workflow', status: 'in_progress' },
      messages: [],
      partsByMessageId: {},
      task: {
        id: 'task-wf-1',
        toolUseId: 'wf-1',
        title: 'Audit',
        workflowName: 'Nightly audit',
        activeText: 'Scanning packages',
        status: 'in_progress',
        taskType: 'local_workflow',
        canStop: true
      }
    })
    expect(workflowModel).toEqual({
      kind: 'workflow',
      toolCallId: 'wf-1',
      title: 'Audit',
      taskId: 'task-wf-1',
      canStop: true,
      status: 'in_progress',
      workflowName: 'Nightly audit',
      activeText: 'Scanning packages'
    })

    const subagentModel = buildAgentTaskInspectorModel({
      tab: {
        toolCallId: 'sub-1',
        title: 'Code Review',
        flowKind: 'subagent',
        status: 'in_progress',
        agentId: 'agent-1',
        role: 'Reviewer'
      },
      messages: [],
      partsByMessageId: {}
    })
    expect(subagentModel).toEqual({
      kind: 'subagent',
      toolCallId: 'sub-1',
      title: 'Code Review',
      status: 'in_progress',
      agentId: 'agent-1',
      role: 'Reviewer'
    })
  })
})
