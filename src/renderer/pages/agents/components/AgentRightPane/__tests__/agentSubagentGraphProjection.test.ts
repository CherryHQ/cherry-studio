import { describe, expect, it } from 'vitest'

import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'

import type { AgentRunTask } from '../agentRightPaneProjection'
import {
  buildSubagentGraphLayout,
  hasSubagentGraphActivity,
  SUBAGENT_GRAPH_ROOT_ID
} from '../agentSubagentGraphProjection'

function makeMessage(id: string, parts: CherryMessagePart[]): CherryUIMessage {
  return {
    id,
    role: 'assistant',
    parts
  }
}

describe('agentSubagentGraphProjection', () => {
  it('builds nested coordinator -> worker -> helper hierarchy with plan thread groups and peer messages', () => {
    const runTasks: AgentRunTask[] = [
      {
        id: 'worker-a',
        title: 'impl-controls',
        status: 'in_progress',
        taskType: 'subagent',
        subagentType: 'worker',
        toolUseId: 'tc-worker-a',
        model: 'Gemini Neon (High)',
        cwd: '/tmp/worktrees/impl-controls',
        groupId: 't1',
        groupTitle: 'Remote protocol',
        activeText: 'Implementing controls',
        usage: { totalTokens: 4200 }
      },
      {
        id: 'helper-a1',
        title: 'controls-helper',
        status: 'in_progress',
        taskType: 'subagent',
        subagentType: 'worker',
        parentTaskId: 'worker-a',
        toolUseId: 'tc-helper-a1',
        groupId: 't1',
        groupTitle: 'Remote protocol'
      },
      {
        id: 'worker-b',
        title: 'impl-tasks',
        status: 'completed',
        taskType: 'subagent',
        subagentType: 'worker',
        toolUseId: 'tc-worker-b',
        cwd: 'inherit',
        activeText: 'swarm_wait',
        groupId: 't1',
        groupTitle: 'Remote protocol'
      },
      {
        id: 'shell-1',
        title: 'pnpm test',
        status: 'completed',
        taskType: 'background_shell'
      }
    ]

    const messages: CherryUIMessage[] = [
      makeMessage('m1', [
        {
          type: 'text',
          text: 'Check the shared schema before merging.',
          providerMetadata: {
            cherry: {
              subagentMessage: {
                messageId: 'board-1',
                senderSessionId: 'worker-a',
                senderTitle: 'impl-controls',
                recipientSessionId: 'worker-b',
                recipientTitle: 'impl-tasks'
              }
            }
          }
        },
        {
          type: 'text',
          text: 'Merged schema looks good.',
          providerMetadata: {
            cherry: {
              subagentMessage: {
                messageId: 'board-2',
                senderSessionId: 'worker-b',
                senderTitle: 'impl-tasks',
                recipientSessionId: 'coordinator',
                recipientTitle: 'coordinator'
              }
            }
          }
        }
      ])
    ]

    const layout = buildSubagentGraphLayout({
      messages,
      partsByMessageId: {},
      runTasks,
      rootLabel: 'Coordinator'
    })

    // Root + 3 subagents (shell task excluded)
    expect(layout.nodes.map((node) => node.id)).toEqual([SUBAGENT_GRAPH_ROOT_ID, 'worker-a', 'helper-a1', 'worker-b'])
    expect(layout.stats).toEqual({
      total: 3,
      active: 2,
      completed: 1,
      stopped: 0,
      error: 0,
      messages: 2
    })
    expect(layout.groups).toEqual([{ id: 't1', title: 'Remote protocol', total: 3, active: 2, completed: 1 }])

    const spawnEdges = layout.edges.filter((edge) => edge.data?.kind === 'spawn')
    expect(spawnEdges.map((edge) => `${edge.source}->${edge.target}`)).toEqual([
      `${SUBAGENT_GRAPH_ROOT_ID}->worker-a`,
      'worker-a->helper-a1',
      `${SUBAGENT_GRAPH_ROOT_ID}->worker-b`
    ])
    // Active spawn edges stay static (animated: false) to avoid xyflow SVG dashdraw GPU spikes (#20874).
    expect(spawnEdges.every((edge) => edge.animated === false)).toBe(true)
    expect(spawnEdges.find((edge) => edge.target === 'worker-a')?.data?.active).toBe(true)
    expect(spawnEdges.find((edge) => edge.target === 'worker-b')?.data?.active).toBeUndefined()

    const messageEdges = layout.edges.filter((edge) => edge.data?.kind === 'message')
    expect(messageEdges).toHaveLength(2)
    const peerEdge = messageEdges.find((edge) => edge.source === 'worker-a' && edge.target === 'worker-b')
    expect(peerEdge?.data?.isPeer).toBe(true)
    expect(peerEdge?.data?.count).toBe(1)
    expect(['source-left', 'source-right']).toContain(peerEdge?.sourceHandle)
    expect(['target-left', 'target-right']).toContain(peerEdge?.targetHandle)

    const reportEdge = messageEdges.find((edge) => edge.source === 'worker-b' && edge.target === SUBAGENT_GRAPH_ROOT_ID)
    expect(reportEdge?.sourceHandle).toBe('source-top')
    expect(['target-left', 'target-right']).toContain(reportEdge?.targetHandle)

    const workerANode = layout.nodes.find((node) => node.id === 'worker-a')
    expect(workerANode?.data.shortCwd).toBe('impl-controls')
    expect(workerANode?.data.model).toBe('Gemini Neon (High)')
    expect(workerANode?.data.sentCount).toBe(1)

    const workerBNode = layout.nodes.find((node) => node.id === 'worker-b')
    expect(workerBNode?.data.cwd).toBeUndefined()
    expect(workerBNode?.data.shortCwd).toBeUndefined()
    expect(workerBNode?.data.summary).toBe('Merged schema looks good.')
  })

  it('keeps ancestors visible when filtering to active or hiding stopped nodes', () => {
    const runTasks: AgentRunTask[] = [
      { id: 'parent', title: 'parent-worker', status: 'stopped', taskType: 'subagent' },
      { id: 'child', title: 'active-helper', status: 'in_progress', taskType: 'subagent', parentTaskId: 'parent' },
      { id: 'done', title: 'done-worker', status: 'completed', taskType: 'subagent' },
      { id: 'stopped-leaf', title: 'killed-worker', status: 'stopped', taskType: 'subagent' }
    ]

    const activeLayout = buildSubagentGraphLayout({
      messages: [],
      partsByMessageId: {},
      runTasks,
      rootLabel: 'Coordinator',
      filter: 'active'
    })
    // Ancestor 'parent' is preserved so 'child' stays attached to root.
    expect(activeLayout.nodes.map((node) => node.id)).toEqual([SUBAGENT_GRAPH_ROOT_ID, 'parent', 'child'])

    const hideStoppedLayout = buildSubagentGraphLayout({
      messages: [],
      partsByMessageId: {},
      runTasks,
      rootLabel: 'Coordinator',
      filter: 'hideStopped'
    })
    expect(hideStoppedLayout.nodes.map((node) => node.id)).toEqual([SUBAGENT_GRAPH_ROOT_ID, 'parent', 'child', 'done'])
  })

  it('guards against cycles in parentTaskId and synthesizes fallback nodes from subagent tool parts', () => {
    const cyclicTasks: AgentRunTask[] = [
      { id: 'a', title: 'A', status: 'in_progress', taskType: 'subagent', parentTaskId: 'b' },
      { id: 'b', title: 'B', status: 'in_progress', taskType: 'subagent', parentTaskId: 'a' }
    ]
    const cyclicLayout = buildSubagentGraphLayout({
      messages: [],
      partsByMessageId: {},
      runTasks: cyclicTasks,
      rootLabel: 'Coordinator'
    })
    const spawnEdges = cyclicLayout.edges.filter((edge) => edge.data?.kind === 'spawn')
    expect(spawnEdges.some((edge) => edge.source === SUBAGENT_GRAPH_ROOT_ID)).toBe(true)

    const fallbackMsg = makeMessage('m-fallback', [
      {
        type: 'tool-Agent',
        toolCallId: 'tc-sub-1',
        state: 'output-available',
        input: { description: 'Research API', model: 'sonnet' },
        output: { sessionId: 'child-1' },
        callProviderMetadata: {
          cherry: {
            canonicalTool: {
              kind: 'subagent',
              description: 'Research API',
              subagentType: 'research',
              sessionId: 'child-1'
            }
          }
        }
      } as unknown as CherryMessagePart
    ])

    expect(hasSubagentGraphActivity([fallbackMsg], {})).toBe(true)
    const fallbackLayout = buildSubagentGraphLayout({
      messages: [fallbackMsg],
      partsByMessageId: {},
      runTasks: [],
      rootLabel: 'Main Agent'
    })
    expect(fallbackLayout.nodes.map((node) => node.id)).toEqual([SUBAGENT_GRAPH_ROOT_ID, 'child-1'])
    expect(fallbackLayout.nodes[1]?.data.label).toBe('Research API')
    expect(fallbackLayout.nodes[1]?.data.status).toBe('completed')
  })
})
