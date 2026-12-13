import { describe, expect, it } from 'vitest'

import { getPartParentToolCallId } from '@renderer/components/chat/messages/tools/toolParentMetadata'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'

import {
  buildAgentRightPaneStatus,
  buildAgentToolFlowProjection,
  findAgentPreviewUrlCandidates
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

// A dsh-runtime tool part: runtime-native lowercase name plus the cherry transport tag its
// stream adapter stamps — the tag is what lets the projection resolve the canonical tool name.
const dshToolPart = (
  toolCallId: string,
  toolName: string,
  state: string,
  input?: { todos?: Array<{ id?: string; content: string; status: string; activeForm?: string; priority?: string }> }
): CherryMessagePart =>
  ({
    type: 'dynamic-tool',
    toolCallId,
    toolName,
    state,
    input,
    callProviderMetadata: {
      cherry: {
        transport: 'dsh-agent',
        tool: { type: 'builtin', name: toolName },
        canonicalTool: {
          kind: 'todo_write',
          rawName: toolName,
          todos: input?.todos ?? []
        }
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
  it.each(['TaskUpdate', 'TodoWrite'])(
    'keeps unfinished %s tasks without claiming activity after their owner settles',
    (toolName) => {
      const parts =
        toolName === 'TaskUpdate'
          ? [
              toolPart(
                'create',
                'TaskCreate',
                undefined,
                'output-available',
                { subject: 'Inspect setup' },
                { task: { id: '1', subject: 'Inspect setup' } }
              ),
              toolPart('start', 'TaskUpdate', undefined, 'output-available', { taskId: '1', status: 'in_progress' })
            ]
          : [
              toolPart('todo', 'TodoWrite', undefined, 'output-available', {
                todos: [{ content: 'Inspect setup', status: 'in_progress', activeForm: 'Inspecting setup' }]
              })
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
      expect(project(['m1']).tasks[0].status).toBe('in_progress')
      for (const active of [[], ['m2']]) {
        const status = project(active)
        expect(status.isTaskPlanActive).toBe(false)
        expect(status.tasks).toEqual([expect.objectContaining({ title: 'Inspect setup', status: 'pending' })])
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
    }
  )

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

  // TodoWrite snapshots and the task ledger both describe the same plan, so the most
  // recently written source owns the status list.
  it('lets the most recent plan writer win between TodoWrite snapshots and the task ledger', () => {
    const snapshotThenLedger = [
      toolPart('todos-1', 'TodoWrite', undefined, 'output-available', {
        todos: [
          { content: 'Design pane', activeForm: 'Designing pane', status: 'completed' },
          { content: 'Wire flow', activeForm: 'Wiring flow', status: 'in_progress' }
        ]
      }),
      toolPart(
        'task-list',
        'TaskList',
        undefined,
        'output-available',
        {},
        {
          tasks: [{ id: 'task-1', subject: 'Review context', status: 'pending', blockedBy: [] }]
        }
      )
    ]

    const ledgerWins = buildAgentRightPaneStatus([message('m1', snapshotThenLedger)], { m1: snapshotThenLedger })
    expect(ledgerWins.tasks.map((task) => task.title)).toEqual(['Review context'])
    expect(ledgerWins.completedTaskCount).toBe(0)
    expect(ledgerWins.totalTaskCount).toBe(1)

    const ledgerThenSnapshot = [
      ...snapshotThenLedger,
      toolPart('todos-2', 'TodoWrite', undefined, 'output-available', {
        todos: [{ content: 'Polish the pane', activeForm: 'Polishing the pane', status: 'in_progress' }]
      })
    ]

    const snapshotWins = buildAgentRightPaneStatus([message('m1', ledgerThenSnapshot)], { m1: ledgerThenSnapshot })
    expect(snapshotWins.tasks.map((task) => task.title)).toEqual(['Polish the pane'])
    expect(snapshotWins.totalTaskCount).toBe(1)
  })

  it('keeps the plan owned by the main agent when spawned runs write todos or tasks', () => {
    const parts = [
      toolPart('todos-main', 'TodoWrite', undefined, 'output-available', {
        todos: [
          { content: 'Design pane', activeForm: 'Designing pane', status: 'completed' },
          { content: 'Wire flow', activeForm: 'Wiring flow', status: 'in_progress' }
        ]
      }),
      // Spawned-run parts arrive parented under their Task tool call and must not own the plan.
      toolPart('child-todos', 'TodoWrite', 'parent-task-call', 'output-available', {
        todos: [{ content: 'Subagent todo', status: 'in_progress' }]
      }),
      toolPart(
        'child-task-create',
        'TaskCreate',
        'parent-task-call',
        'output-available',
        { subject: 'Subagent ledger row' },
        {
          task: { id: '1', subject: 'Subagent ledger row' }
        }
      ),
      // The dsh runtime parents spawned-run parts through its own metadata namespace.
      {
        type: 'dynamic-tool',
        toolCallId: 'dsh-child-todos',
        toolName: 'todo_write',
        state: 'output-available',
        input: { todos: [{ content: 'Dsh child todo', status: 'in_progress' }] },
        callProviderMetadata: {
          cherry: {
            transport: 'dsh-agent',
            parentToolCallId: 'dsh-parent-task-call',
            tool: { type: 'builtin', name: 'todo_write' }
          }
        }
      } as unknown as CherryMessagePart
    ]

    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })

    expect(status.tasks.map((task) => task.title)).toEqual(['Design pane', 'Wire flow'])
    expect(status.completedTaskCount).toBe(1)
    expect(status.totalTaskCount).toBe(2)
  })

  it('projects the latest successful dsh todo_write snapshot into status tasks', () => {
    const parts = [
      dshToolPart('dsh-todos-1', 'todo_write', 'output-available', {
        todos: [
          { content: 'Inspect the runtime', status: 'completed' },
          { content: 'Wire the status pane', status: 'in_progress' }
        ]
      }),
      dshToolPart('dsh-todos-failed', 'todo_write', 'output-error', {
        todos: [{ content: 'Do not show this failed snapshot', status: 'in_progress' }]
      }),
      dshToolPart('dsh-todos-2', 'todo_write', 'output-available', {
        todos: [
          { content: 'Wire the status pane', status: 'completed' },
          { content: 'Verify the projection', status: 'pending' }
        ]
      })
    ]
    const messages = [message('m1', parts)]

    const status = buildAgentRightPaneStatus(messages, { m1: parts })

    expect(status.tasks.map(({ title, status }) => ({ title, status }))).toEqual([
      {
        title: 'Wire the status pane',
        status: 'completed'
      },
      {
        title: 'Verify the projection',
        status: 'pending'
      }
    ])
    expect(status.completedTaskCount).toBe(1)
    expect(status.totalTaskCount).toBe(2)
  })

  it('clears dsh status tasks when todo_write succeeds with an empty snapshot', () => {
    const parts = [
      dshToolPart('dsh-todos-1', 'todo_write', 'output-available', {
        todos: [{ content: 'Temporary task', status: 'completed' }]
      }),
      dshToolPart('dsh-todos-2', 'todo_write', 'output-available', { todos: [] })
    ]
    const messages = [message('m1', parts)]

    const status = buildAgentRightPaneStatus(messages, { m1: parts })

    expect(status.tasks).toEqual([])
    expect(status.completedTaskCount).toBe(0)
    expect(status.totalTaskCount).toBe(0)
  })

  it('uses SDK task subject fields instead of ordinal ids', () => {
    const parts = [
      toolPart(
        'task-list',
        'TaskList',
        undefined,
        'output-available',
        {},
        {
          tasks: [{ id: '1', subject: '构建瑞士风格 AI 产品发布 PPT', status: 'completed', blockedBy: [] }]
        }
      )
    ]
    const messages = [message('m1', parts)]

    const status = buildAgentRightPaneStatus(messages, { m1: parts })

    expect(status.tasks).toEqual([
      {
        id: '1',
        title: '构建瑞士风格 AI 产品发布 PPT',
        status: 'completed'
      }
    ])
    expect(status.completedTaskCount).toBe(1)
    expect(status.totalTaskCount).toBe(1)
  })

  it('merges TaskUpdate into a pending TaskCreate by SDK ordinal id before create output arrives', () => {
    const parts = [
      toolPart('task-create', 'TaskCreate', undefined, 'input-available', {
        subject: '制作瑞士风格AI产品发布PPT',
        description: '基于瑞士国际主义风格制作发布 PPT',
        activeForm: '制作瑞士风格AI产品发布PPT'
      }),
      toolPart('task-update', 'TaskUpdate', undefined, 'output-available', {
        taskId: '1',
        status: 'in_progress',
        activeForm: '制作瑞士风格AI产品发布PPT'
      })
    ]
    const messages = [message('m1', parts)]

    const status = buildAgentRightPaneStatus(messages, { m1: parts })

    expect(status.tasks).toEqual([
      {
        id: '1',
        title: '制作瑞士风格AI产品发布PPT',
        activeText: '制作瑞士风格AI产品发布PPT',
        status: 'in_progress'
      }
    ])
    expect(status.totalTaskCount).toBe(1)
  })

  it('keeps a session-wide TaskList scoped when loaded history starts at the current plan', () => {
    const parts = [
      toolPart(
        'create-current',
        'TaskCreate',
        undefined,
        'output-available',
        { subject: 'Start the current task' },
        'Task #11 created successfully: Start the current task'
      ),
      toolPart(
        'list-all',
        'TaskList',
        undefined,
        'output-available',
        {},
        {
          tasks: [
            { id: '1', subject: 'Finish the unloaded old task', status: 'completed', blockedBy: [] },
            { id: '11', subject: 'Start the current task', status: 'pending', blockedBy: [] }
          ]
        }
      )
    ]
    const messages = [message('m2', parts)]

    const status = buildAgentRightPaneStatus(messages, { m2: parts })

    expect(status.tasks).toEqual([
      expect.objectContaining({ id: '11', title: 'Start the current task', status: 'pending' })
    ])
  })

  it('starts a new task plan when a later turn creates tasks after the previous plan completed', () => {
    const completedParts = [
      toolPart('create-old', 'TaskCreate', undefined, 'input-available', { subject: 'Finish the old task' }),
      toolPart('complete-old-1', 'TaskUpdate', undefined, 'output-available', {
        taskId: '1',
        status: 'completed'
      })
    ]
    const newParts = [
      toolPart(
        'create-new',
        'TaskCreate',
        undefined,
        'output-available',
        { subject: 'Start the new task' },
        'Task #11 created successfully: Start the new task'
      ),
      toolPart('complete-new', 'TaskUpdate', undefined, 'output-available', {
        taskId: '11',
        status: 'completed'
      }),
      toolPart(
        'list-all',
        'TaskList',
        undefined,
        'output-available',
        {},
        {
          tasks: [
            { id: '1', subject: 'Finish the old task', status: 'completed', blockedBy: [] },
            { id: '11', subject: 'Start the new task', status: 'completed', blockedBy: [] }
          ]
        }
      )
    ]
    const messages = [message('m1', completedParts), message('m2', newParts)]

    const status = buildAgentRightPaneStatus(messages, { m1: completedParts, m2: newParts })

    expect(status.tasks).toHaveLength(1)
    expect(status.tasks[0]).toMatchObject({ id: '11', title: 'Start the new task', status: 'completed' })
    expect(status.completedTaskCount).toBe(1)
    expect(status.totalTaskCount).toBe(1)
  })

  it('starts a new task plan after the previous plan completes earlier in the same assistant message', () => {
    const oldParts = [
      toolPart(
        'create-old',
        'TaskCreate',
        undefined,
        'output-available',
        { subject: 'Finish the old task' },
        'Task #1 created successfully: Finish the old task'
      )
    ]
    const transitionParts = [
      toolPart('complete-old', 'TaskUpdate', undefined, 'output-available', {
        taskId: '1',
        status: 'completed'
      }),
      toolPart(
        'create-new',
        'TaskCreate',
        undefined,
        'output-available',
        { subject: 'Start the new task' },
        'Task #11 created successfully: Start the new task'
      ),
      toolPart(
        'list-all',
        'TaskList',
        undefined,
        'output-available',
        {},
        {
          tasks: [
            { id: '1', subject: 'Finish the old task', status: 'completed', blockedBy: [] },
            { id: '11', subject: 'Start the new task', status: 'pending', blockedBy: [] }
          ]
        }
      )
    ]
    const messages = [message('m1', oldParts), message('m2', transitionParts)]

    const status = buildAgentRightPaneStatus(messages, { m1: oldParts, m2: transitionParts })

    expect(status.tasks).toEqual([
      expect.objectContaining({ id: '11', title: 'Start the new task', status: 'pending' })
    ])
  })

  it('clears the current plan when TaskList returns an empty task array', () => {
    const parts = [
      toolPart('create', 'TaskCreate', undefined, 'input-available', { subject: 'Temporary task' }),
      toolPart('list', 'TaskList', undefined, 'output-available', {}, { tasks: [] })
    ]

    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })

    expect(status.tasks).toEqual([])
    expect(status.totalTaskCount).toBe(0)
  })

  it('clears the current plan when TaskList returns No tasks found', () => {
    const parts = [
      toolPart('create', 'TaskCreate', undefined, 'input-available', { subject: 'Temporary task' }),
      toolPart('list', 'TaskList', undefined, 'output-available', {}, 'No tasks found')
    ]

    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })

    expect(status.tasks).toEqual([])
    expect(status.totalTaskCount).toBe(0)
  })

  it('clears the current plan when TaskList wraps No tasks found in content', () => {
    const parts = [
      toolPart('create', 'TaskCreate', undefined, 'input-available', { subject: 'Temporary task' }),
      toolPart('list', 'TaskList', undefined, 'output-available', {}, { content: 'No tasks found' })
    ]

    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })

    expect(status.tasks).toEqual([])
    expect(status.totalTaskCount).toBe(0)
  })

  it('removes deleted TaskList rows without counting them as completed', () => {
    const parts = [
      toolPart('create-1', 'TaskCreate', undefined, 'input-available', { subject: 'Remove this task' }),
      toolPart('create-2', 'TaskCreate', undefined, 'input-available', { subject: 'Keep this task' }),
      toolPart(
        'list',
        'TaskList',
        undefined,
        'output-available',
        {},
        {
          tasks: [
            { id: '1', subject: 'Remove this task', status: 'deleted' },
            { id: '2', subject: 'Keep this task', status: 'pending' }
          ]
        }
      )
    ]

    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })

    expect(status.tasks).toEqual([{ id: '2', title: 'Keep this task', status: 'pending' }])
    expect(status.completedTaskCount).toBe(0)
    expect(status.totalTaskCount).toBe(1)
  })

  it.each([{ success: true }, 'Updated task #1 deleted'])(
    'removes a completed task after confirmed deletion (%j)',
    (output) => {
      const parts = [
        toolPart('create', 'TaskCreate', undefined, 'input-available', { subject: 'Finished task' }),
        toolPart('complete', 'TaskUpdate', undefined, 'output-available', { taskId: '1', status: 'completed' }),
        toolPart('delete', 'TaskUpdate', undefined, 'output-available', { taskId: '1', status: 'deleted' }, output)
      ]

      const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })

      expect(status.tasks).toEqual([])
      expect(status.completedTaskCount).toBe(0)
      expect(status.totalTaskCount).toBe(0)
    }
  )

  it('starts a new plan without unfinished tasks from an earlier assistant message', () => {
    const oldParts = [
      toolPart('create-old', 'TaskCreate', undefined, 'input-available', { subject: 'Unfinished old task' }),
      toolPart('start-old', 'TaskUpdate', undefined, 'output-available', { taskId: '1', status: 'in_progress' })
    ]
    const newParts = [
      toolPart(
        'create-new',
        'TaskCreate',
        undefined,
        'output-available',
        { subject: 'New task' },
        'Task #11 created successfully: New task'
      ),
      toolPart('complete-new', 'TaskUpdate', undefined, 'output-available', { taskId: '11', status: 'completed' })
    ]

    const status = buildAgentRightPaneStatus([message('m1', oldParts), message('m2', newParts)], {
      m1: oldParts,
      m2: newParts
    })

    expect(status.tasks).toEqual([expect.objectContaining({ id: '11', title: 'New task', status: 'completed' })])
    expect(status.completedTaskCount).toBe(1)
    expect(status.totalTaskCount).toBe(1)
  })

  it('keeps consecutive TaskCreate rows in the same assistant message in one plan', () => {
    const parts = [
      toolPart('create-1', 'TaskCreate', undefined, 'input-available', { subject: 'First task' }),
      toolPart('create-2', 'TaskCreate', undefined, 'input-available', { subject: 'Second task' })
    ]

    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })

    expect(status.tasks).toEqual([
      expect.objectContaining({ id: '1', title: 'First task', status: 'pending' }),
      expect.objectContaining({ id: '2', title: 'Second task', status: 'pending' })
    ])
    expect(status.totalTaskCount).toBe(2)
  })

  it('preserves the current plan while TaskList is waiting for output', () => {
    const parts = [
      toolPart('create', 'TaskCreate', undefined, 'input-available', { subject: 'Existing task' }),
      toolPart('list', 'TaskList', undefined, 'input-available', {})
    ]

    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })

    expect(status.tasks).toEqual([expect.objectContaining({ id: '1', title: 'Existing task', status: 'pending' })])
    expect(status.totalTaskCount).toBe(1)
  })

  it('removes current plan tasks missing from a successful TaskList snapshot', () => {
    const parts = [
      toolPart('create-1', 'TaskCreate', undefined, 'input-available', { subject: 'Missing task' }),
      toolPart('create-2', 'TaskCreate', undefined, 'input-available', { subject: 'Remaining task' }),
      toolPart(
        'list',
        'TaskList',
        undefined,
        'output-available',
        {},
        {
          tasks: [{ id: '2', subject: 'Remaining task', status: 'completed' }]
        }
      )
    ]

    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })

    expect(status.tasks).toEqual([{ id: '2', title: 'Remaining task', status: 'completed' }])
    expect(status.completedTaskCount).toBe(1)
    expect(status.totalTaskCount).toBe(1)
  })

  it('preserves the current plan when TaskList output contains no snapshot', () => {
    const parts = [
      toolPart('create', 'TaskCreate', undefined, 'input-available', { subject: 'Existing task' }),
      toolPart('list', 'TaskList', undefined, 'output-available', {}, {})
    ]

    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })

    expect(status.tasks).toEqual([expect.objectContaining({ id: '1', title: 'Existing task', status: 'pending' })])
    expect(status.totalTaskCount).toBe(1)
  })

  it('removes a task using a normalized deleted status from TaskUpdate output', () => {
    const parts = [
      toolPart('create', 'TaskCreate', undefined, 'input-available', { subject: 'Temporary task' }),
      toolPart(
        'delete',
        'TaskUpdate',
        undefined,
        'output-available',
        { taskId: '1' },
        { success: true, status: ' DeLeTeD ' }
      )
    ]

    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })

    expect(status.tasks).toEqual([])
    expect(status.completedTaskCount).toBe(0)
    expect(status.totalTaskCount).toBe(0)
  })

  it.each(['output-error', 'output-denied'])('preserves a task when deletion ends in %s', (state) => {
    const parts = [
      toolPart('create', 'TaskCreate', undefined, 'input-available', { subject: 'Existing task' }),
      toolPart('delete', 'TaskUpdate', undefined, state, { taskId: '1', status: 'deleted' })
    ]

    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })

    expect(status.tasks).toEqual([expect.objectContaining({ id: '1', title: 'Existing task', status: 'pending' })])
    expect(status.totalTaskCount).toBe(1)
  })

  it('preserves a task when TaskUpdate explicitly reports a failed deletion', () => {
    const parts = [
      toolPart('create', 'TaskCreate', undefined, 'input-available', { subject: 'Existing task' }),
      toolPart(
        'delete',
        'TaskUpdate',
        undefined,
        'output-available',
        { taskId: '1', status: 'deleted' },
        { success: false, error: 'not found' }
      )
    ]

    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })

    expect(status.tasks).toEqual([expect.objectContaining({ id: '1', title: 'Existing task', status: 'pending' })])
    expect(status.totalTaskCount).toBe(1)
  })

  it('preserves the original task status when deletion returns a plain-text failure', () => {
    const parts = [
      toolPart('create-1', 'TaskCreate', undefined, 'input-available', { subject: 'First task' }),
      toolPart('create-2', 'TaskCreate', undefined, 'input-available', { subject: 'Existing task' }),
      toolPart('start', 'TaskUpdate', undefined, 'output-available', { taskId: '2', status: 'in_progress' }),
      toolPart(
        'delete',
        'TaskUpdate',
        undefined,
        'output-available',
        { taskId: '2', status: 'deleted' },
        'Task #2 not found'
      )
    ]

    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })

    expect(status.tasks).toEqual([
      expect.objectContaining({ id: '1', title: 'First task', status: 'pending' }),
      expect.objectContaining({ id: '2', title: 'Existing task', status: 'in_progress' })
    ])
    expect(status.totalTaskCount).toBe(2)
  })

  it('starts a new plan without unfinished TaskList-only history from an earlier message', () => {
    const oldParts = [
      toolPart(
        'list',
        'TaskList',
        undefined,
        'output-available',
        {},
        {
          tasks: [{ id: '1', subject: 'Old task', status: 'pending' }]
        }
      )
    ]
    const newParts = [
      toolPart(
        'create',
        'TaskCreate',
        undefined,
        'output-available',
        { subject: 'New task' },
        {
          task: { id: '11', subject: 'New task' }
        }
      )
    ]

    const status = buildAgentRightPaneStatus([message('m1', oldParts), message('m2', newParts)], {
      m1: oldParts,
      m2: newParts
    })

    expect(status.tasks).toEqual([expect.objectContaining({ id: '11', title: 'New task', status: 'pending' })])
    expect(status.totalTaskCount).toBe(1)
  })

  it('adopts TaskList-only rows when TaskCreate follows in the same message', () => {
    const parts = [
      toolPart(
        'list',
        'TaskList',
        undefined,
        'output-available',
        {},
        {
          tasks: [{ id: '1', subject: 'Listed task', status: 'pending' }]
        }
      ),
      toolPart('create', 'TaskCreate', undefined, 'input-available', { subject: 'Created task' })
    ]

    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })

    expect(status.tasks).toEqual([
      { id: '1', title: 'Listed task', status: 'pending' },
      expect.objectContaining({ id: '2', title: 'Created task', status: 'pending' })
    ])
    expect(status.totalTaskCount).toBe(2)
  })

  it('clears adopted TaskList-only rows when TaskCreate starts in a later message', () => {
    const oldParts = [
      toolPart(
        'list',
        'TaskList',
        undefined,
        'output-available',
        {},
        {
          tasks: [{ id: '1', subject: 'Listed task', status: 'pending' }]
        }
      ),
      toolPart('create-old', 'TaskCreate', undefined, 'input-available', { subject: 'Created task' })
    ]
    const newParts = [
      toolPart(
        'create-new',
        'TaskCreate',
        undefined,
        'output-available',
        { subject: 'New task' },
        {
          task: { id: '11', subject: 'New task' }
        }
      )
    ]

    const status = buildAgentRightPaneStatus([message('m1', oldParts), message('m2', newParts)], {
      m1: oldParts,
      m2: newParts
    })

    expect(status.tasks).toEqual([expect.objectContaining({ id: '11', title: 'New task', status: 'pending' })])
    expect(status.totalTaskCount).toBe(1)
  })

  it('keeps the first TaskList message when a repeated snapshot precedes TaskCreate', () => {
    const snapshot = { tasks: [{ id: '1', subject: 'Old task', status: 'in_progress' }] }
    const oldParts = [toolPart('list-old', 'TaskList', undefined, 'output-available', {}, snapshot)]
    const newParts = [
      toolPart('list-again', 'TaskList', undefined, 'output-available', {}, snapshot),
      toolPart(
        'create',
        'TaskCreate',
        undefined,
        'output-available',
        { subject: 'New task' },
        {
          task: { id: '11', subject: 'New task' }
        }
      )
    ]

    const status = buildAgentRightPaneStatus([message('m1', oldParts), message('m2', newParts)], {
      m1: oldParts,
      m2: newParts
    })

    expect(status.tasks).toEqual([expect.objectContaining({ id: '11', title: 'New task', status: 'pending' })])
    expect(status.totalTaskCount).toBe(1)
  })

  it('restores a task from paged history through TaskUpdate after the loaded task is deleted', () => {
    const parts = [
      toolPart(
        'create',
        'TaskCreate',
        undefined,
        'output-available',
        { subject: 'Loaded task' },
        {
          task: { id: '2', subject: 'Loaded task' }
        }
      ),
      toolPart(
        'delete',
        'TaskUpdate',
        undefined,
        'output-available',
        { taskId: '2', status: 'deleted' },
        { success: true, taskId: '2', updatedFields: ['status'] }
      ),
      toolPart('update', 'TaskUpdate', undefined, 'output-available', { taskId: '1', status: 'in_progress' })
    ]

    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })

    expect(status.tasks).toEqual([expect.objectContaining({ id: '1', status: 'in_progress' })])
    expect(status.totalTaskCount).toBe(1)
  })

  it('removes all tasks, including rows restored by TaskUpdate, on an empty TaskList snapshot', () => {
    const parts = [
      toolPart('create', 'TaskCreate', undefined, 'input-available', { subject: 'Plan task' }),
      toolPart('update', 'TaskUpdate', undefined, 'output-available', { taskId: '9', status: 'in_progress' }),
      toolPart('list', 'TaskList', undefined, 'output-available', {}, { tasks: [] })
    ]

    const restoredParts = parts.slice(0, 2)
    const restoredStatus = buildAgentRightPaneStatus([message('m1', restoredParts)], { m1: restoredParts })

    expect(restoredStatus.tasks).toEqual([
      expect.objectContaining({ id: '1', status: 'pending' }),
      expect.objectContaining({ id: '9', status: 'in_progress' })
    ])

    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })

    expect(status.tasks).toEqual([])
    expect(status.totalTaskCount).toBe(0)
  })

  it('preserves the current plan when a streaming TaskList already carries an empty output', () => {
    const parts = [
      toolPart('create', 'TaskCreate', undefined, 'input-available', { subject: 'Existing task' }),
      toolPart('list', 'TaskList', undefined, 'input-available', {}, { tasks: [] })
    ]

    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })

    expect(status.tasks).toEqual([expect.objectContaining({ id: '1', title: 'Existing task', status: 'pending' })])
    expect(status.totalTaskCount).toBe(1)
  })

  it.each([
    { state: 'input-available', output: { tasks: [] } },
    { state: 'output-available', output: {} }
  ])('preserves a TodoWrite snapshot when TaskList has no confirmed snapshot: $state', ({ state, output }) => {
    const parts = [
      toolPart('todos', 'TodoWrite', undefined, 'output-available', {
        todos: [{ content: 'Existing todo', status: 'in_progress' }]
      }),
      toolPart('list', 'TaskList', undefined, state, {}, output)
    ]

    const status = buildAgentRightPaneStatus([message('m1', parts)], { m1: parts })

    expect(status.tasks).toEqual([{ id: 'todo:0:Existing todo', title: 'Existing todo', status: 'in_progress' }])
    expect(status.completedTaskCount).toBe(0)
    expect(status.totalTaskCount).toBe(1)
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
})
