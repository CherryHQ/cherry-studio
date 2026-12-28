import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { CherryUIMessage } from '@shared/data/types/message'

import type { AgentRunTask } from '../agentRightPaneProjection'
import AgentSubagentGraphPanel from '../AgentSubagentGraphPanel'
import {
  SUBAGENT_GRAPH_NODE_TYPE,
  type SubagentGraphAnyNodeModel,
  type SubagentGraphEdgeModel
} from '../agentSubagentGraphProjection'

const { fitViewMock, zoomInMock, zoomOutMock } = vi.hoisted(() => ({
  fitViewMock: vi.fn(),
  zoomInMock: vi.fn(),
  zoomOutMock: vi.fn()
}))

vi.mock('@cherrystudio/ui', async (original) => original())
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params
        ? `${key}:${Object.entries(params)
            .map(([k, v]) => `${k}=${String(v)}`)
            .join(',')}`
        : key
  })
}))

vi.mock('@xyflow/react', async () => {
  const React = await import('react')
  return {
    Background: () => React.createElement('div', { 'data-testid': 'flow-background' }),
    BackgroundVariant: { Dots: 'dots' },
    Handle: () => React.createElement('span', { 'data-testid': 'flow-handle' }),
    MarkerType: { ArrowClosed: 'arrowclosed' },
    MiniMap: () => React.createElement('div', { 'data-testid': 'flow-minimap' }),
    PanOnScrollMode: { Free: 'free' },
    Position: { Bottom: 'bottom', Left: 'left', Right: 'right', Top: 'top' },
    ReactFlow: ({
      children,
      edges,
      nodeTypes,
      nodes,
      onEdgeClick,
      onInit,
      onNodeClick,
      onNodeDoubleClick
    }: {
      children: ReactNode
      edges: SubagentGraphEdgeModel[]
      nodeTypes: Record<string, React.ComponentType<any>>
      nodes: SubagentGraphAnyNodeModel[]
      onEdgeClick?: (event: React.MouseEvent, edge: SubagentGraphEdgeModel) => void
      onInit?: (instance: {
        fitView: typeof fitViewMock
        zoomIn: typeof zoomInMock
        zoomOut: typeof zoomOutMock
      }) => void
      onNodeClick?: (event: React.MouseEvent, node: SubagentGraphAnyNodeModel) => void
      onNodeDoubleClick?: (event: React.MouseEvent, node: SubagentGraphAnyNodeModel) => void
    }) => {
      React.useEffect(() => {
        onInit?.({ fitView: fitViewMock, zoomIn: zoomInMock, zoomOut: zoomOutMock })
      }, [onInit])

      return React.createElement(
        'div',
        { 'data-testid': 'react-flow' },
        nodes.map((node) => {
          const NodeComponent = nodeTypes[node.type ?? SUBAGENT_GRAPH_NODE_TYPE]
          return React.createElement(
            'div',
            {
              key: node.id,
              'data-testid': `mock-node-${node.id}`,
              onClick: (event: React.MouseEvent) => onNodeClick?.(event, node),
              onDoubleClick: (event: React.MouseEvent) => onNodeDoubleClick?.(event, node)
            },
            React.createElement(NodeComponent, {
              data: node.data,
              id: node.id,
              selected: node.selected ?? false
            })
          )
        }),
        edges.map((edge) =>
          React.createElement('button', {
            key: edge.id,
            type: 'button',
            'data-testid': `mock-edge-${edge.id}`,
            onClick: (event: React.MouseEvent) => onEdgeClick?.(event, edge)
          })
        ),
        children
      )
    }
  }
})

afterEach(() => {
  fitViewMock.mockReset()
})

describe('AgentSubagentGraphPanel', () => {
  const sampleTasks: AgentRunTask[] = [
    {
      id: 'w1',
      title: 'impl-controls',
      status: 'in_progress',
      taskType: 'subagent',
      toolUseId: 'tc-w1',
      subagentType: 'worker',
      model: 'Gemini Neon (High)',
      cwd: '/repo/worktrees/controls',
      groupId: 'g1',
      groupTitle: 'Protocol'
    },
    {
      id: 'w2',
      title: 'impl-tasks',
      status: 'stopped',
      taskType: 'subagent',
      toolUseId: 'tc-w2',
      subagentType: 'worker',
      groupId: 'g1',
      groupTitle: 'Protocol'
    }
  ]

  const sampleMessages: CherryUIMessage[] = [
    {
      id: 'm1',
      role: 'assistant',
      parts: [
        {
          type: 'text',
          text: 'Please review the controls payload.',
          providerMetadata: {
            cherry: {
              subagentMessage: {
                messageId: 'msg-1',
                senderSessionId: 'w1',
                senderTitle: 'impl-controls',
                recipientSessionId: 'w2',
                recipientTitle: 'impl-tasks'
              }
            }
          }
        }
      ]
    }
  ]

  it('renders empty state when there are no subagents', () => {
    render(<AgentSubagentGraphPanel messages={[]} partsByMessageId={{}} runTasks={[]} rootLabel="Coordinator" />)
    expect(screen.getByText('agent.right_pane.subagent_graph.empty')).toBeInTheDocument()
  })

  it('inspects worker nodes, opens subagent flow, inspects message edges, and filters stopped workers', () => {
    const onOpenFlow = vi.fn()
    render(
      <AgentSubagentGraphPanel
        messages={sampleMessages}
        partsByMessageId={{}}
        runTasks={sampleTasks}
        rootLabel="Coordinator"
        onOpenFlow={onOpenFlow}
      />
    )

    // Group chip & both workers visible initially
    expect(screen.getAllByText('Protocol').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByTestId('mock-node-w1')).toBeInTheDocument()
    expect(screen.getByTestId('mock-node-w2')).toBeInTheDocument()

    // Clicking a worker opens inspector with Open flow action
    fireEvent.click(screen.getByTestId('mock-node-w1'))
    const inspector = screen.getByTestId('subagent-graph-node-inspector')
    expect(inspector).toHaveTextContent('/repo/worktrees/controls')
    expect(inspector).toHaveTextContent('Please review the controls payload.')

    fireEvent.click(screen.getByRole('button', { name: /agent\.right_pane\.subagent_graph\.open_flow/ }))
    expect(onOpenFlow).toHaveBeenCalledWith({
      toolCallId: 'tc-w1',
      title: 'impl-controls',
      flowKind: 'subagent',
      role: 'worker'
    })

    // Double-clicking also opens worker flow
    fireEvent.doubleClick(screen.getByTestId('mock-node-w2'))
    expect(onOpenFlow).toHaveBeenLastCalledWith({
      toolCallId: 'tc-w2',
      title: 'impl-tasks',
      flowKind: 'subagent',
      role: 'worker'
    })

    // Clicking the peer message edge shows its message log
    fireEvent.click(screen.getByTestId('mock-edge-msg:w1:w2'))
    const edgeInspector = screen.getByTestId('subagent-graph-edge-inspector')
    expect(edgeInspector).toHaveTextContent('Please review the controls payload.')

    // Hide stopped removes w2 while keeping w1
    fireEvent.click(screen.getByRole('button', { name: 'agent.right_pane.subagent_graph.filter_hide_stopped' }))
    expect(screen.getByTestId('mock-node-w1')).toBeInTheDocument()
    expect(screen.queryByTestId('mock-node-w2')).toBeNull()
  })
})
