import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TOPIC_MESSAGE_FLOW_NODE_TYPE, TopicMessageFlowCanvas, type TopicMessageFlowLayout } from '../index'

const graph: TopicMessageFlowLayout = {
  activeNodeId: 'assistant-1',
  edges: [
    {
      id: 'user-1-assistant-1',
      source: 'user-1',
      target: 'assistant-1',
      animated: false,
      data: {
        isActivePath: true,
        isInactiveBranch: false,
        isSiblingBranch: false
      }
    }
  ],
  nodes: [
    {
      id: 'user-1',
      type: TOPIC_MESSAGE_FLOW_NODE_TYPE,
      position: { x: 0, y: 0 },
      data: {
        createdAt: '2026-01-01T00:00:00.000Z',
        isActive: false,
        isInactiveBranch: false,
        isOnActivePath: true,
        messageId: 'user-1',
        preview: 'Plan the topic branch',
        role: 'user',
        status: 'success'
      }
    },
    {
      id: 'assistant-1',
      type: TOPIC_MESSAGE_FLOW_NODE_TYPE,
      position: { x: 260, y: 120 },
      data: {
        createdAt: '2026-01-01T00:01:00.000Z',
        isActive: true,
        isInactiveBranch: false,
        isOnActivePath: true,
        messageId: 'assistant-1',
        modelId: 'openai/gpt-5-codex',
        preview: 'Here is the branch overview.',
        role: 'assistant',
        status: 'success',
        siblingsGroupId: 2
      }
    }
  ],
  stats: {
    activePathLength: 2,
    branchCount: 1,
    nodeCount: 2
  }
}

function readViewportAttributes(element: HTMLElement) {
  return {
    x: Number(element.getAttribute('data-viewport-x')),
    y: Number(element.getAttribute('data-viewport-y')),
    zoom: Number(element.getAttribute('data-viewport-zoom'))
  }
}

describe('TopicMessageFlowCanvas', () => {
  let clientWidthSpy: ReturnType<typeof vi.spyOn>
  let clientHeightSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    clientWidthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
    clientHeightSpy = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
  })

  afterEach(() => {
    clientWidthSpy.mockRestore()
    clientHeightSpy.mockRestore()
  })

  it('centers a distant active node instead of the root', async () => {
    render(
      <TopicMessageFlowCanvas
        graph={{
          ...graph,
          nodes: graph.nodes.map((node) =>
            node.id === graph.activeNodeId ? { ...node, position: { x: 4000, y: 8000 } } : node
          )
        }}
        onNodeSelect={vi.fn()}
      />
    )
    const flow = await screen.findByTestId('topic-message-flow-canvas')
    await waitFor(() => {
      const viewport = readViewportAttributes(flow)
      expect(viewport.x).toBeCloseTo(-3093.5, 6)
      expect(viewport.y).toBeCloseTo(-6547.6, 6)
      expect(viewport.zoom).toBeCloseTo(0.85, 6)
    })
  })

  it('centers an active root even when another node retains an active marker', async () => {
    render(<TopicMessageFlowCanvas graph={{ ...graph, activeNodeId: 'user-1' }} onNodeSelect={vi.fn()} />)
    const flow = await screen.findByTestId('topic-message-flow-canvas')
    await waitFor(() => {
      const viewport = readViewportAttributes(flow)
      expect(viewport.x).toBeCloseTo(306.5, 6)
      expect(viewport.y).toBeCloseTo(252.4, 6)
      expect(viewport.zoom).toBeCloseTo(0.85, 6)
    })
  })

  it.each([null, 'missing-node'])('keeps the root top offset for invalid active id %s', async (activeNodeId) => {
    render(<TopicMessageFlowCanvas graph={{ ...graph, activeNodeId }} onNodeSelect={vi.fn()} />)
    const flow = await screen.findByTestId('topic-message-flow-canvas')
    await waitFor(() => {
      const viewport = readViewportAttributes(flow)
      expect(viewport.x).toBeCloseTo(306.5, 6)
      expect(viewport.y).toBeCloseTo(64, 6)
      expect(viewport.zoom).toBeCloseTo(0.85, 6)
    })
  })

  it('uses free scroll panning while retaining pinch zoom', async () => {
    render(<TopicMessageFlowCanvas graph={graph} onNodeSelect={vi.fn()} />)
    const flow = await screen.findByTestId('topic-message-flow-canvas')

    const initial = readViewportAttributes(flow)
    fireEvent.wheel(flow, { deltaX: 50, deltaY: 120 })
    const afterPan = readViewportAttributes(flow)
    expect(afterPan.x).toBeCloseTo(initial.x - 50, 6)
    expect(afterPan.y).toBeCloseTo(initial.y - 120, 6)
    expect(afterPan.zoom).toBeCloseTo(initial.zoom, 6)

    fireEvent.wheel(flow, { ctrlKey: true, deltaY: 200, clientX: 400, clientY: 300 })
    const afterPinch = readViewportAttributes(flow)
    expect(afterPinch.zoom).toBeLessThan(afterPan.zoom)
  })

  it.each(['width', 'height'] as const)(
    'waits across frames for a positive %s before consuming focus',
    async (dimension) => {
      const dimensionSpy = dimension === 'width' ? clientWidthSpy : clientHeightSpy
      dimensionSpy.mockReturnValue(0)
      render(<TopicMessageFlowCanvas graph={graph} onNodeSelect={vi.fn()} />)

      await act(async () => {
        await new Promise((resolve) => window.requestAnimationFrame(resolve))
        await new Promise((resolve) => window.requestAnimationFrame(resolve))
      })
      expect(screen.queryByTestId('topic-message-flow-canvas')).not.toBeInTheDocument()

      dimensionSpy.mockReturnValue(dimension === 'width' ? 800 : 600)
      const flow = await screen.findByTestId('topic-message-flow-canvas')
      await waitFor(() => {
        const viewport = readViewportAttributes(flow)
        expect(viewport.x).toBeCloseTo(85.5, 6)
        expect(viewport.y).toBeCloseTo(150.4, 6)
        expect(viewport.zoom).toBeCloseTo(0.85, 6)
      })
    }
  )

  it('does not refocus the canvas when only node preview changes', async () => {
    const { rerender } = render(<TopicMessageFlowCanvas graph={graph} onNodeSelect={vi.fn()} />)
    const flow = await screen.findByTestId('topic-message-flow-canvas')

    // Pan away from the initial viewport first.
    fireEvent.wheel(flow, { deltaX: 0, deltaY: 200 })
    const panned = readViewportAttributes(flow)

    rerender(
      <TopicMessageFlowCanvas
        graph={{
          ...graph,
          nodes: graph.nodes.map((node) =>
            node.id === 'assistant-1'
              ? { ...node, data: { ...node.data, preview: 'Streaming preview changed.' } }
              : node
          )
        }}
        onNodeSelect={vi.fn()}
      />
    )

    await waitFor(() => {
      expect(flow.querySelector('[data-message-id="assistant-1"]')?.getAttribute('aria-label')).toContain(
        'Streaming preview changed.'
      )
    })
    await act(async () => {
      await new Promise((resolve) => window.requestAnimationFrame(resolve))
    })

    expect(readViewportAttributes(flow)).toEqual(panned)
  })

  it('keeps the current viewport when the graph changes with the same active node and pane focus key', async () => {
    const { rerender } = render(<TopicMessageFlowCanvas graph={graph} onNodeSelect={vi.fn()} focusKey="docked:0" />)
    const flow = await screen.findByTestId('topic-message-flow-canvas')

    fireEvent.wheel(flow, { deltaX: 120, deltaY: 0 })
    const panned = readViewportAttributes(flow)

    rerender(
      <TopicMessageFlowCanvas
        graph={{
          ...graph,
          edges: [
            ...graph.edges,
            {
              id: 'assistant-1-user-2',
              source: 'assistant-1',
              target: 'user-2',
              data: {
                isActivePath: true,
                isInactiveBranch: false,
                isSiblingBranch: false
              }
            }
          ],
          nodes: [
            {
              ...graph.nodes[0],
              position: { x: 96, y: 0 }
            },
            ...graph.nodes.slice(1),
            {
              id: 'user-2',
              type: TOPIC_MESSAGE_FLOW_NODE_TYPE,
              position: { x: 96, y: 240 },
              data: {
                createdAt: '2026-01-01T00:02:00.000Z',
                isActive: true,
                isInactiveBranch: false,
                isOnActivePath: true,
                messageId: 'user-2',
                preview: 'Continue from here.',
                role: 'user',
                status: 'success'
              }
            }
          ],
          activeNodeId: graph.activeNodeId,
          stats: {
            activePathLength: 3,
            branchCount: 1,
            nodeCount: 3
          }
        }}
        onNodeSelect={vi.fn()}
        focusKey="docked:0"
      />
    )

    await waitFor(() => {
      expect(flow.querySelector('[data-message-id="user-2"]')).toBeInTheDocument()
    })
    await act(async () => {
      await new Promise((resolve) => window.requestAnimationFrame(resolve))
    })

    expect(readViewportAttributes(flow)).toEqual(panned)
  })

  it('waits for the pane layout before mounting the graph canvas', async () => {
    const { rerender } = render(<TopicMessageFlowCanvas graph={graph} onNodeSelect={vi.fn()} layoutReady={false} />)

    expect(screen.queryByTestId('topic-message-flow-canvas')).not.toBeInTheDocument()

    rerender(<TopicMessageFlowCanvas graph={graph} onNodeSelect={vi.fn()} layoutReady />)

    expect(await screen.findByTestId('topic-message-flow-canvas')).toBeInTheDocument()
  })

  it('refocuses when the pane layout focus key changes', async () => {
    const { rerender } = render(
      <TopicMessageFlowCanvas graph={{ ...graph, activeNodeId: 'user-1' }} onNodeSelect={vi.fn()} focusKey="docked:0" />
    )
    const flow = await screen.findByTestId('topic-message-flow-canvas')

    fireEvent.wheel(flow, { deltaX: 150, deltaY: 150 })
    const panned = readViewportAttributes(flow)

    const updatedGraph = { ...graph, activeNodeId: 'user-1' }
    rerender(<TopicMessageFlowCanvas graph={updatedGraph} onNodeSelect={vi.fn()} focusKey="docked:0" />)
    await act(() => new Promise((resolve) => window.requestAnimationFrame(resolve)))
    expect(readViewportAttributes(flow)).toEqual(panned)

    rerender(<TopicMessageFlowCanvas graph={updatedGraph} onNodeSelect={vi.fn()} focusKey="docked:1" />)

    await waitFor(() => {
      const viewport = readViewportAttributes(flow)
      expect(viewport.x).toBeCloseTo(306.5, 6)
      expect(viewport.y).toBeCloseTo(252.4, 6)
      expect(viewport.zoom).toBeCloseTo(0.85, 6)
    })
  })

  it('calls onNodeSelect with the clicked message id', async () => {
    const onNodeSelect = vi.fn()

    render(<TopicMessageFlowCanvas graph={graph} onNodeSelect={onNodeSelect} />)

    const flow = await screen.findByTestId('topic-message-flow-canvas')
    fireEvent.click(flow.querySelector('[data-message-id="assistant-1"]')!)

    expect(onNodeSelect).toHaveBeenCalledWith('assistant-1')
  })

  it('calls onNodeContextMenu with the right-clicked message id', async () => {
    const onNodeContextMenu = vi.fn()

    render(<TopicMessageFlowCanvas graph={graph} onNodeSelect={vi.fn()} onNodeContextMenu={onNodeContextMenu} />)

    const flow = await screen.findByTestId('topic-message-flow-canvas')
    fireEvent.contextMenu(flow.querySelector('[data-message-id="user-1"]')!)

    expect(onNodeContextMenu).toHaveBeenCalledWith('user-1')
  })
})
