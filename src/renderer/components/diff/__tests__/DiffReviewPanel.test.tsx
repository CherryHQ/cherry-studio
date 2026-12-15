import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { defineUiPlugin, UiPluginRegistry } from '@cherrystudio/plugin-sdk/ui'
import {
  agentDiffSourceSlot,
  type AgentDiffSourceContribution,
  type AgentSessionScope
} from '@cherrystudio/plugin-sdk/ui/agent'

import DiffReviewPanel from '../DiffReviewPanel'
import type { StyledDiffViewProps } from '../StyledDiffView'

const capturedDiffViews: StyledDiffViewProps[] = []

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('../StyledDiffView', () => ({
  StyledDiffView: (props: StyledDiffViewProps) => {
    capturedDiffViews.push(props)
    const filePath = props.source.kind === 'file-diff' ? props.source.fileDiff.name : props.source.filePath
    const body =
      props.source.kind === 'patch'
        ? props.source.patch
        : props.source.kind === 'hunks'
          ? props.source.hunks.map((h) => `${h.oldString ?? ''}->${h.newString ?? ''}`).join('|')
          : props.source.fileDiff.name
    return (
      <div
        data-testid="styled-diff-view"
        data-kind={props.source.kind}
        data-file={filePath}
        data-style={props.diffStyle}>
        <span>{body || props.emptyMessage}</span>
        {props.onLineComment ? (
          <button
            type="button"
            onClick={() =>
              props.onLineComment?.({
                side: 'additions',
                startLine: 1,
                endLine: 1,
                lines: 'added line',
                comment: 'Looks good'
              })
            }>
            Trigger line comment
          </button>
        ) : null}
        {props.loadDiffFiles ? (
          <button
            type="button"
            onClick={() => {
              void props.loadDiffFiles?.({} as never)
            }}>
            Trigger load full contents
          </button>
        ) : null}
      </div>
    )
  }
}))

const baseSessionScope: AgentSessionScope = {
  sessionId: 'session-1',
  workspaceId: 'ws-1',
  workspacePath: '/repo',
  isStreaming: false
}

function makeTurnBuiltInSource(): AgentDiffSourceContribution {
  return {
    id: 'host.session-turns',
    order: 100,
    listScopes: () => [
      { id: 'session:all', kind: 'turn', group: 'session', label: 'All session changes', badge: '+2 -1' },
      { id: 'turn:m1', kind: 'turn', group: 'session', label: 'Turn 1 (1)' }
    ],
    listFiles: async (_ctx, scopeId) => {
      if (scopeId === 'tool-call:tc-9') {
        return [{ path: 'src/tool.ts', previousPath: null, kind: 'added', additions: 3, deletions: 0, binary: false }]
      }
      return [
        { path: 'src/a.ts', previousPath: null, kind: 'modified', additions: 2, deletions: 1, binary: false },
        { path: 'src/deleted.ts', previousPath: null, kind: 'deleted', additions: 0, deletions: 4, binary: false }
      ]
    },
    loadFileDiff: async (_ctx, scopeId, file) => ({
      format: 'hunks',
      path: file.path,
      previousPath: file.previousPath,
      kind: file.kind,
      binary: false,
      hunks: [{ oldString: `old:${scopeId}`, newString: `new:${file.path}` }],
      truncated: false
    })
  }
}

describe('DiffReviewPanel', () => {
  it('renders built-in non-Git scopes, tree search, diff rendering, and line comments without plugins', async () => {
    capturedDiffViews.length = 0
    const registry = new UiPluginRegistry()
    const onLineComment = vi.fn()
    const onOpenFileInEditor = vi.fn()

    render(
      <DiffReviewPanel
        active
        scope={baseSessionScope}
        builtInSource={makeTurnBuiltInSource()}
        registry={registry}
        onLineComment={onLineComment}
        onOpenFileInEditor={onOpenFileInEditor}
      />
    )

    expect(await screen.findByTestId('diff-scope-picker')).toHaveTextContent('All session changes')
    expect(await screen.findByTestId('styled-diff-view')).toHaveTextContent('old:session:all->new:src/a.ts')

    fireEvent.click(screen.getByRole('button', { name: 'Trigger line comment' }))
    expect(onLineComment).toHaveBeenCalledWith('src/a.ts', {
      side: 'additions',
      startLine: 1,
      endLine: 1,
      lines: 'added line',
      comment: 'Looks good'
    })

    fireEvent.click(screen.getByRole('button', { name: 'agent.diff.open_file' }))
    expect(onOpenFileInEditor).toHaveBeenCalledWith('src/a.ts')

    fireEvent.change(screen.getByTestId('diff-file-search-input'), { target: { value: 'deleted' } })
    expect(screen.queryByRole('button', { name: /a\.ts/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /deleted\.ts/ })).toBeInTheDocument()
  })

  it('merges plugin diff sources by order, isolates throwing plugins, supports full load and subscribe refresh', async () => {
    capturedDiffViews.length = 0
    const registry = new UiPluginRegistry()
    let subscriberCallback: (() => void) | undefined
    let fileVersion = 1
    const loadFileContents = vi.fn().mockResolvedValue({ oldContents: 'full old', newContents: 'full new' })
    const loadFileDiff = vi.fn(async (_ctx, _scopeId, file, opts?: { full?: boolean }) => ({
      format: 'patch' as const,
      path: file.path,
      previousPath: null,
      kind: file.kind,
      binary: false,
      patch: opts?.full ? `full-patch-v${fileVersion}` : `truncated-patch-v${fileVersion}`,
      truncated: !opts?.full
    }))

    registry.registerPlugin(
      defineUiPlugin({
        id: 'plugin.broken',
        setup(ctx) {
          ctx.slots.register(agentDiffSourceSlot, {
            id: 'broken.source',
            order: -5,
            listScopes: () => {
              throw new Error('broken plugin')
            },
            listFiles: async () => [],
            loadFileDiff: async () => ({
              format: 'hunks',
              path: 'x',
              previousPath: null,
              kind: 'modified',
              binary: false,
              hunks: [],
              truncated: false
            })
          })
        }
      })
    )

    registry.registerPlugin(
      defineUiPlugin({
        id: 'plugin.workspace',
        setup(ctx) {
          ctx.slots.register(agentDiffSourceSlot, {
            id: 'workspace.changes',
            order: 10,
            listScopes: () => [{ id: 'working-tree', kind: 'working-tree', group: 'workspace', label: 'Working tree' }],
            listFiles: async () => [
              { path: 'README.md', previousPath: null, kind: 'modified', additions: 5, deletions: 2, binary: false }
            ],
            loadFileDiff,
            loadFileContents,
            subscribe: (_scope, onChange) => {
              subscriberCallback = onChange
              return () => {
                subscriberCallback = undefined
              }
            },
            headerActions: ({ refresh }) => (
              <button type="button" data-testid="plugin-header-action" onClick={refresh}>
                Stage all
              </button>
            ),
            fileActions: ({ file }) => (
              <button type="button" data-testid={`plugin-file-action-${file.path}`}>
                Stage {file.path}
              </button>
            )
          })
        }
      })
    )

    render(
      <DiffReviewPanel active scope={baseSessionScope} builtInSource={makeTurnBuiltInSource()} registry={registry} />
    )

    expect(await screen.findByTestId('diff-scope-picker')).toHaveTextContent('Working tree')
    expect(await screen.findByTestId('styled-diff-view')).toHaveTextContent('truncated-patch-v1')
    expect(screen.getByTestId('plugin-header-action')).toBeInTheDocument()
    expect(screen.getAllByTestId('plugin-file-action-README.md').length).toBeGreaterThan(0)

    // Full diff expansion from truncation banner.
    fireEvent.click(screen.getByRole('button', { name: 'agent.diff.load_full_diff' }))
    await waitFor(() => {
      expect(screen.getByTestId('styled-diff-view')).toHaveTextContent('full-patch-v1')
    })

    // loadDiffFiles bridge invokes loadFileContents.
    fireEvent.click(screen.getByRole('button', { name: 'Trigger load full contents' }))
    await waitFor(() => {
      expect(loadFileContents).toHaveBeenCalledTimes(1)
    })

    // Subscription triggers reload cleanly.
    fileVersion = 2
    act(() => {
      subscriberCallback?.()
    })
    await waitFor(() => {
      expect(screen.getByTestId('styled-diff-view')).toHaveTextContent('full-patch-v2')
    })
  })

  it('navigates directly to turn and tool-call targets via targetRequest', async () => {
    const registry = new UiPluginRegistry()
    const { rerender } = render(
      <DiffReviewPanel
        active
        scope={baseSessionScope}
        builtInSource={makeTurnBuiltInSource()}
        targetRequest={{ seq: 1, target: { kind: 'turn', turnId: 'm1', filePath: 'src/deleted.ts' } }}
        registry={registry}
      />
    )

    expect(await screen.findByTestId('diff-scope-picker')).toHaveTextContent('Turn 1 (1)')
    expect(await screen.findByTestId('styled-diff-view')).toHaveTextContent('old:turn:m1->new:src/deleted.ts')

    rerender(
      <DiffReviewPanel
        active
        scope={baseSessionScope}
        builtInSource={makeTurnBuiltInSource()}
        targetRequest={{ seq: 2, target: { kind: 'tool-call', toolCallId: 'tc-9', filePath: 'src/tool.ts' } }}
        registry={registry}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('styled-diff-view')).toHaveTextContent('old:tool-call:tc-9->new:src/tool.ts')
    })
  })
})
