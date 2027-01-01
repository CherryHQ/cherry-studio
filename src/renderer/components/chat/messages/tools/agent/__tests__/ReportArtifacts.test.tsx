import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement } from 'react'
import type * as ReactI18next from 'react-i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { loggerService } from '@logger'
import enUs from '@renderer/i18n/locales/en-us.json'
import { ipcApi } from '@renderer/ipc'
import { setInlineFilePathHomePath } from '@renderer/utils/filePath'
import { fileErrorCodes } from '@shared/ipc/errors/file'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { ExternalOpenTarget } from '@shared/types/externalApp'

import { MessageListProvider } from '../../../MessageListProvider'
import { defaultMessageRenderConfig, type MessageListProviderValue } from '../../../types'
import type { ToolCallView, ToolExecutionState } from '../../model/toolCallView'
import {
  getLocalWrittenFilePaths,
  getReportArtifactsViewModel,
  isReportArtifactsToolResponse,
  MessageReportArtifacts
} from '../ReportArtifacts'

function artifactView(
  overrides: {
    id?: string
    input?: unknown
    rawOutput?: unknown
    phase?: 'running' | 'done' | 'error' | 'aborted'
    mcp?: ToolCallView['identity']['mcp']
  } = {}
): ToolCallView {
  const id = overrides.id ?? 'tool-call-1'
  const phase = overrides.phase ?? 'done'
  const execution: ToolExecutionState =
    phase === 'running'
      ? { phase: 'running' }
      : phase === 'error'
        ? { phase: 'error', errorText: 'failed' }
        : phase === 'aborted'
          ? { phase: 'aborted' }
          : { phase: 'done', output: { storage: 'inline', raw: overrides.rawOutput, isError: false } }

  return {
    id,
    identity: {
      toolCallId: id,
      wireName: overrides.mcp ? `${overrides.mcp.serverId}__report_artifacts` : 'report_artifacts',
      displayName: 'report_artifacts',
      toolType: overrides.mcp ? 'mcp' : 'builtin',
      ...(overrides.mcp ? { mcp: overrides.mcp } : {})
    },
    input: overrides.input ?? {},
    execution,
    turnEnded: false
  }
}

// The global UI mock does not implement DropdownMenuTrigger's asChild contract,
// so use the real menu primitives for these interaction tests.
vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

const { externalOpenTargets, mockOpenTarget, mockUseExternalOpenTargets } = vi.hoisted(() => {
  const targets: ExternalOpenTarget[] = [
    { id: 'system_default', kind: 'system_default' },
    { id: 'file_manager', kind: 'file_manager' }
  ]
  const openTarget = vi.fn().mockResolvedValue(undefined)
  return {
    externalOpenTargets: targets,
    mockOpenTarget: openTarget,
    mockUseExternalOpenTargets: vi.fn(
      (targetPath: string, _pathKind: 'file' | 'directory', options?: { enabled?: boolean }) => ({
        data: options?.enabled
          ? { pathKind: 'file' as const, recommendedTargetId: 'system_default', targets }
          : undefined,
        error: undefined,
        targets: options?.enabled ? targets : [],
        openTarget: (target: ExternalOpenTarget) => openTarget(targetPath, target)
      })
    )
  }
})

vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn().mockResolvedValue(undefined) } }))

vi.mock('@renderer/hooks/useExternalOpenTargets', () => ({
  useExternalOpenTargets: mockUseExternalOpenTargets
}))

vi.mock('@renderer/components/OpenTarget', () => ({
  getOpenTargetBadge: () => undefined,
  getOpenTargetLabel: (target: ExternalOpenTarget) =>
    target.kind === 'system_default'
      ? 'Open File'
      : target.kind === 'file_manager'
        ? 'Finder'
        : (target.name ?? target.id),
  OpenTargetIcon: ({ target }: { target: ExternalOpenTarget }) => <span data-testid={`${target.id}-icon`} />
}))

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({
    t: (key: string, options?: { format?: string; count?: number }) => {
      const messages: Record<string, string> = enUs
      if (key.startsWith('chat.input.tools.file_type.') || key.startsWith('files.')) {
        return messages[key]?.replace('{{format}}', options?.format ?? '') ?? key
      }
      if (key === 'chat.artifacts.show_remaining') {
        return messages[key].replace('{{count}}', String(options?.count))
      }
      if (key === 'common.collapse') return 'Collapse'
      if (key === 'common.preview') return 'Preview'
      if (key === 'common.copied') return 'Copied'
      if (key === 'common.copy') return 'Copy'
      if (key === 'chat.input.tools.open_file') return 'Open File'
      if (key === 'chat.input.tools.open_file_error') return 'Failed to open file'
      if (key === 'chat.input.tools.open_preview') return 'Open preview'
      if (key === 'chat.input.tools.open_with') return 'Open with'
      if (key === 'chat.input.tools.file_not_found') return 'File not found'
      if (key === 'agent.session.file_manager.finder') return 'Finder'
      return key
    }
  })
}))

vi.mock('@iconify/react', () => ({
  addCollection: vi.fn(),
  Icon: ({ icon }: { icon: string }) => <span data-icon={icon} />
}))

vi.mock('@renderer/utils/platform', () => ({
  isMac: true,
  isWin: false,
  platform: 'darwin'
}))

const renderWithProvider = (ui: ReactElement, actions: MessageListProviderValue['actions'] = {}) => {
  const value: MessageListProviderValue = {
    state: {
      topic: { id: 'topic-1', name: 'Topic' } as MessageListProviderValue['state']['topic'],
      messages: [],
      partsByMessageId: {},
      messageNavigation: 'none',
      estimateSize: 0,
      overscan: 0,
      loadOlderDelayMs: 0,
      loadingResetDelayMs: 0,
      renderConfig: defaultMessageRenderConfig
    },
    actions,
    meta: { selectionLayer: false }
  }

  return render(<MessageListProvider value={value}>{ui}</MessageListProvider>)
}

describe('MessageReportArtifacts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setInlineFilePathHomePath(undefined)
  })

  it.each([1, 3])('keeps all %i deliverables accessible without a disclosure control', (count) => {
    renderWithProvider(
      <MessageReportArtifacts
        toolResponses={[
          artifactView({
            id: 'small-list',
            input: { artifacts: Array.from({ length: count }, (_, index) => ({ path: `dist/file-${index}.md` })) }
          })
        ]}
      />
    )

    expect(screen.getAllByRole('button', { name: /^Preview / })).toHaveLength(count)
    expect(screen.queryByRole('button', { name: /Show remaining files/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Collapse' })).not.toBeInTheDocument()
  })

  it.each([4, 12])('makes all %i deliverables reachable by keyboard and allows collapsing again', async (count) => {
    const user = userEvent.setup()
    renderWithProvider(
      <MessageReportArtifacts
        toolResponses={[
          artifactView({
            id: 'large-list',
            input: { artifacts: Array.from({ length: count }, (_, index) => ({ path: `dist/file-${index}.md` })) }
          })
        ]}
      />
    )

    expect(screen.getAllByRole('button', { name: /^Preview / })).toHaveLength(3)
    expect(screen.queryByRole('button', { name: 'Preview file-3.md' })).not.toBeInTheDocument()
    const toggle = screen.getByRole('button', { name: `Show remaining files (${count - 3})` })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')

    await user.tab({ shift: true })
    expect(toggle).toHaveFocus()
    await user.keyboard('{Enter}')

    expect(screen.getAllByRole('button', { name: /^Preview / })).toHaveLength(count)
    expect(screen.getByRole('button', { name: `Preview file-${count - 1}.md` })).toBeInTheDocument()
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(toggle).toHaveAccessibleName('Collapse')
    expect(toggle).toHaveFocus()

    await user.keyboard(' ')

    expect(screen.getAllByRole('button', { name: /^Preview / })).toHaveLength(3)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveAccessibleName(`Show remaining files (${count - 3})`)
    expect(toggle).toHaveFocus()
  })

  it('renders declared deliverables from tool arguments', () => {
    renderWithProvider(
      <MessageReportArtifacts
        toolResponses={[
          artifactView({
            input: {
              summary: 'Created final outputs',
              artifacts: [{ path: 'dist/report.md', description: 'Report' }]
            },
            rawOutput: 'Recorded 1 artifact(s).'
          })
        ]}
      />
    )

    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeInTheDocument()
    expect(screen.getByText('report.md')).toBeInTheDocument()
  })

  it.each([
    ['slides.PPTX', 'PowerPoint presentation'],
    ['legacy.ppt', 'PowerPoint presentation'],
    ['report.docx', 'Word document'],
    ['report.pdf', 'PDF document'],
    ['report.md', 'Markdown document'],
    ['page.html', 'HTML webpage'],
    ['sheet.xlsx', 'Excel spreadsheet'],
    ['data.csv', 'CSV spreadsheet'],
    ['slides.odp', 'OpenDocument presentation'],
    ['document.odt', 'OpenDocument document'],
    ['sheet.ods', 'OpenDocument spreadsheet'],
    ['photo.PNG', 'Image'],
    ['music.mp3', 'Audio'],
    ['movie.mp4', 'Video'],
    ['backup.tar.gz', 'Archive'],
    ['data.json', 'JSON file'],
    ['script.py', 'PY file'],
    ['unknown.xyz', 'XYZ file'],
    ['unknown.constructor', 'CONSTRUCTOR file'],
    ['README', 'File'],
    ['.gitignore', 'File'],
    ['report.', 'File']
  ])('labels %s as %s without requiring a preview action', (fileName, label) => {
    renderWithProvider(
      <MessageReportArtifacts
        toolResponses={[
          artifactView({
            id: 'file-type-test',
            input: { artifacts: [{ path: `/folder.with.dots/${fileName}` }] }
          })
        ]}
      />
    )

    expect(screen.getByText(label)).toBeInTheDocument()
    expect(screen.queryByText('Open preview')).not.toBeInTheDocument()
  })

  it('uses the latest declaration for duplicate artifact paths', () => {
    renderWithProvider(
      <MessageReportArtifacts
        toolResponses={[
          artifactView({
            input: {
              summary: 'First summary',
              artifacts: [{ path: 'dist/report.md', description: 'Draft' }]
            }
          }),
          artifactView({
            id: 'tool-call-2',
            input: {
              summary: 'Final summary',
              artifacts: [{ path: 'dist/report.md', description: 'Final report' }]
            }
          })
        ]}
      />
    )

    expect(screen.getAllByRole('button', { name: 'Preview report.md' })).toHaveLength(1)
  })

  it('previews on card click and opens externally from the open-with menu', async () => {
    const user = userEvent.setup()
    const openArtifactFile = vi.fn().mockResolvedValue(undefined)

    renderWithProvider(
      <MessageReportArtifacts
        toolResponses={[
          artifactView({
            input: { artifacts: [{ path: 'dist/report（终稿·含批注）.docx' }] }
          })
        ]}
      />,
      { openArtifactFile, resolvePath: (path) => `/workspace/${path}` }
    )

    const artifactPath = '/workspace/dist/report（终稿·含批注）.docx'
    expect(screen.getByText('Open preview')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Preview report（终稿·含批注）.docx' }))
    await waitFor(() => {
      expect(openArtifactFile).toHaveBeenCalledWith(artifactPath)
    })

    await user.click(screen.getByRole('button', { name: 'Open with report（终稿·含批注）.docx' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Open File' }))
    await waitFor(() => {
      expect(mockOpenTarget).toHaveBeenCalledWith(artifactPath, externalOpenTargets[0])
    })
  })

  it('resolves home-relative artifact paths before previewing or opening externally', async () => {
    const user = userEvent.setup()
    const openArtifactFile = vi.fn().mockResolvedValue(undefined)
    setInlineFilePathHomePath('/Users/alice')

    renderWithProvider(
      <MessageReportArtifacts
        toolResponses={[
          artifactView({
            input: { artifacts: [{ path: '~/Desktop/report.html' }] }
          })
        ]}
      />,
      { openArtifactFile }
    )

    fireEvent.click(screen.getByRole('button', { name: 'Preview report.html' }))
    await waitFor(() => {
      expect(openArtifactFile).toHaveBeenCalledWith('/Users/alice/Desktop/report.html')
    })

    await user.click(screen.getByRole('button', { name: 'Open with report.html' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Open File' }))
    await waitFor(() => {
      expect(mockOpenTarget).toHaveBeenCalledWith('/Users/alice/Desktop/report.html', externalOpenTargets[0])
    })
  })

  it('reveals an artifact while the external application list is still loading', async () => {
    const user = userEvent.setup()
    await mockUseExternalOpenTargets.withImplementation(
      () => ({ data: undefined, error: undefined, targets: [], openTarget: mockOpenTarget }),
      async () => {
        renderWithProvider(
          <MessageReportArtifacts
            toolResponses={[
              artifactView({
                input: { artifacts: [{ path: '/workspace/report.md' }] }
              })
            ]}
          />
        )
        await user.click(screen.getByRole('button', { name: 'Open with report.md' }))
        await user.click(await screen.findByRole('menuitem', { name: 'Finder' }))
        await waitFor(() => {
          expect(ipcApi.request).toHaveBeenCalledWith('file.show_in_folder', {
            kind: 'path',
            path: '/workspace/report.md'
          })
        })
      }
    )
  })

  it('runs artifact actions from the right-click context menu', async () => {
    const user = userEvent.setup()
    const copyText = vi.fn().mockResolvedValue(undefined)

    renderWithProvider(
      <MessageReportArtifacts
        toolResponses={[
          artifactView({
            input: { artifacts: [{ path: '/workspace/dist/report.md' }] }
          })
        ]}
      />,
      { copyText }
    )

    const previewButton = screen.getByRole('button', { name: 'Preview report.md' })
    expect(previewButton).toHaveAttribute('aria-disabled', 'true')
    expect(previewButton).not.toBeDisabled()

    const openContextMenu = () => fireEvent.contextMenu(screen.getByText('report.md'))

    openContextMenu()
    await user.click(await screen.findByRole('menuitem', { name: 'Open File' }))
    openContextMenu()
    await user.click(await screen.findByRole('menuitem', { name: 'Finder' }))
    openContextMenu()
    await user.click(await screen.findByRole('menuitem', { name: 'Copy' }))

    await waitFor(() => {
      expect(mockOpenTarget).toHaveBeenCalledWith('/workspace/dist/report.md', externalOpenTargets[0])
      expect(ipcApi.request).toHaveBeenCalledWith('file.show_in_folder', {
        kind: 'path',
        path: '/workspace/dist/report.md'
      })
      expect(copyText).toHaveBeenCalledWith('/workspace/dist/report.md', { successMessage: 'Copied' })
    })
  })

  it('notifies file not found when revealing a missing artifact fails with OPEN_TARGET_UNAVAILABLE missing', async () => {
    const user = userEvent.setup()
    const notifyError = vi.fn()
    vi.mocked(ipcApi.request).mockRejectedValueOnce(
      new IpcError(fileErrorCodes.OPEN_TARGET_UNAVAILABLE, 'unavailable', {
        path: '/workspace/missing.md',
        reason: 'missing'
      })
    )

    renderWithProvider(
      <MessageReportArtifacts
        toolResponses={[
          artifactView({
            input: { artifacts: [{ path: '/workspace/missing.md' }] }
          })
        ]}
      />,
      { notifyError }
    )

    await user.click(screen.getByRole('button', { name: 'Open with missing.md' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Finder' }))

    await waitFor(() => {
      expect(notifyError).toHaveBeenCalledWith('File not found')
    })
  })

  it.each([
    new IpcError(fileErrorCodes.OPEN_TARGET_UNAVAILABLE, 'unavailable', {
      path: '/workspace/locked.md',
      reason: 'inaccessible'
    }),
    new Error('boom')
  ])('notifies open file error when revealing an artifact fails for non-missing reasons (%#)', async (revealError) => {
    const user = userEvent.setup()
    const notifyError = vi.fn()
    vi.mocked(ipcApi.request).mockRejectedValueOnce(revealError)

    renderWithProvider(
      <MessageReportArtifacts
        toolResponses={[
          artifactView({
            input: { artifacts: [{ path: '/workspace/locked.md' }] }
          })
        ]}
      />,
      { notifyError }
    )

    await user.click(screen.getByRole('button', { name: 'Open with locked.md' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Finder' }))

    await waitFor(() => {
      expect(notifyError).toHaveBeenCalledWith('Failed to open file')
    })
  })

  it('suppresses changedPaths file_changes when openDiffReview is active while preserving explicit report_artifacts outputs', () => {
    const openDiffReview = vi.fn()
    const { rerender } = renderWithProvider(
      <MessageReportArtifacts
        toolResponses={[
          artifactView({
            input: { artifacts: [{ path: '/workspace/dist/summary.md' }] }
          })
        ]}
        changedPaths={['/workspace/src/math.ts', '/workspace/src/version.ts']}
      />
    )

    expect(screen.getByText('chat.profile_pane.tabs.outputs')).toBeInTheDocument()
    expect(screen.getByText('chat.artifacts.file_changes')).toBeInTheDocument()
    expect(screen.getByText('math.ts')).toBeInTheDocument()

    rerender(
      <MessageListProvider
        value={{
          state: {
            topic: { id: 'topic-1', name: 'Topic' } as MessageListProviderValue['state']['topic'],
            messages: [],
            partsByMessageId: {},
            messageNavigation: 'none',
            estimateSize: 0,
            overscan: 0,
            loadOlderDelayMs: 0,
            loadingResetDelayMs: 0,
            renderConfig: defaultMessageRenderConfig
          },
          actions: { openDiffReview },
          meta: { selectionLayer: false }
        }}>
        <MessageReportArtifacts
          toolResponses={[
            artifactView({
              input: { artifacts: [{ path: '/workspace/dist/summary.md' }] }
            })
          ]}
          changedPaths={['/workspace/src/math.ts', '/workspace/src/version.ts']}
        />
      </MessageListProvider>
    )

    expect(screen.getByText('chat.profile_pane.tabs.outputs')).toBeInTheDocument()
    expect(screen.getByText('summary.md')).toBeInTheDocument()
    expect(screen.queryByText('chat.artifacts.file_changes')).not.toBeInTheDocument()
    expect(screen.queryByText('math.ts')).not.toBeInTheDocument()
  })

  it('merges overlapping turn diff stats onto output cards and keeps remaining changed files beneath', () => {
    const openDiffReview = vi.fn()
    const openArtifactFile = vi.fn()
    const summary = {
      turnId: 'turn-merge',
      partial: false,
      files: [
        {
          path: 'dist/summary.md',
          previousPath: null,
          kind: 'added' as const,
          additions: 20,
          deletions: 0,
          binary: false
        },
        {
          path: 'src/retry.ts',
          previousPath: null,
          kind: 'modified' as const,
          additions: 14,
          deletions: 3,
          binary: false
        }
      ],
      totalAdditions: 34,
      totalDeletions: 3
    }
    const turnDiffStore = {
      hasTurnDiff: (id: string) => id === 'msg-1',
      subscribe: () => () => {},
      getSnapshot: (id: string) => (id === 'msg-1' ? summary : undefined)
    }

    render(
      <MessageListProvider
        value={{
          state: {
            topic: { id: 'topic-1', name: 'Topic' } as MessageListProviderValue['state']['topic'],
            messages: [],
            partsByMessageId: {},
            messageNavigation: 'none',
            estimateSize: 0,
            overscan: 0,
            loadOlderDelayMs: 0,
            loadingResetDelayMs: 0,
            renderConfig: defaultMessageRenderConfig,
            turnDiffStore
          },
          actions: { openDiffReview, openArtifactFile },
          meta: { selectionLayer: false }
        }}>
        <MessageReportArtifacts
          messageId="msg-1"
          toolResponses={[
            artifactView({
              input: { artifacts: [{ path: '/workspace/dist/summary.md' }] }
            })
          ]}
        />
      </MessageListProvider>
    )

    // Overlapping file renders once inside Outputs with both preview and clickable diff trigger.
    expect(screen.getAllByText('summary.md')).toHaveLength(1)
    expect(screen.getByText('+20')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'agent.diff.turn_bar.review summary.md' }))
    expect(openDiffReview).toHaveBeenCalledWith({
      kind: 'turn',
      turnId: 'turn-merge',
      filePath: 'dist/summary.md'
    })

    // Non-overlapping code diff renders once beneath in the aligned TurnDiffFileCardSection.
    expect(screen.getByText('retry.ts')).toBeInTheDocument()
    expect(screen.getByTestId('agent-turn-diff-bar-turn-merge')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'agent.diff.turn_bar.review retry.ts' }))
    expect(openDiffReview).toHaveBeenCalledWith({
      kind: 'turn',
      turnId: 'turn-merge',
      filePath: 'src/retry.ts'
    })
  })

  it('omits a duplicate diff section when every changed file is already merged into outputs', () => {
    const openDiffReview = vi.fn()
    const summary = {
      turnId: 'turn-all-merged',
      partial: false,
      files: [
        {
          path: 'dist/summary.md',
          previousPath: null,
          kind: 'added' as const,
          additions: 12,
          deletions: 0,
          binary: false
        }
      ],
      totalAdditions: 12,
      totalDeletions: 0
    }
    const turnDiffStore = {
      hasTurnDiff: (id: string) => id === 'msg-2',
      subscribe: () => () => {},
      getSnapshot: (id: string) => (id === 'msg-2' ? summary : undefined)
    }

    render(
      <MessageListProvider
        value={{
          state: {
            topic: { id: 'topic-1', name: 'Topic' } as MessageListProviderValue['state']['topic'],
            messages: [],
            partsByMessageId: {},
            messageNavigation: 'none',
            estimateSize: 0,
            overscan: 0,
            loadOlderDelayMs: 0,
            loadingResetDelayMs: 0,
            renderConfig: defaultMessageRenderConfig,
            turnDiffStore
          },
          actions: { openDiffReview },
          meta: { selectionLayer: false }
        }}>
        <MessageReportArtifacts
          messageId="msg-2"
          toolResponses={[
            artifactView({
              input: { artifacts: [{ path: '/workspace/dist/summary.md' }] }
            })
          ]}
        />
      </MessageListProvider>
    )

    expect(screen.getAllByText('summary.md')).toHaveLength(1)
    expect(screen.queryByText('agent.diff.turn_bar.files_changed')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'agent.diff.turn_bar.review' }))
    expect(openDiffReview).toHaveBeenCalledWith({ kind: 'turn', turnId: 'turn-all-merged' })
  })

  describe('exit animation click guards (#31509)', () => {
    // Radix Presence caches getComputedStyle(node) on mount and reads animationName again on close.
    // A Proxy keeps animationName live so the menu stays mounted through the simulated exit window.
    function mockMenuExitAnimation() {
      const original = window.getComputedStyle.bind(window)
      return vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudoElement) => {
        const styles = original(element, pseudoElement)
        if (
          element instanceof HTMLElement &&
          (element.dataset.slot === 'dropdown-menu-content' || element.dataset.slot === 'context-menu-content')
        ) {
          return new Proxy(styles, {
            get(target, prop, receiver) {
              if (prop === 'animationName') {
                return element.dataset.state === 'closed' ? 'menu-exit' : 'menu-enter'
              }
              const value = Reflect.get(target, prop, receiver)
              return typeof value === 'function' ? value.bind(target) : value
            }
          })
        }
        return styles
      })
    }

    async function flushFrameAndMicrotasks() {
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
      await Promise.resolve()
    }

    it('ignores a click on the retained default-app item after Escape during the exit animation', async () => {
      const user = userEvent.setup()
      const loggerErrorSpy = vi.spyOn(loggerService, 'error').mockImplementation(() => {})
      const computedStyleSpy = mockMenuExitAnimation()

      try {
        renderWithProvider(
          <MessageReportArtifacts
            toolResponses={[
              artifactView({
                input: { artifacts: [{ path: '/workspace/report.pdf' }] }
              })
            ]}
          />
        )

        await user.click(screen.getByRole('button', { name: 'Open with report.pdf' }))
        const defaultItem = await screen.findByRole('menuitem', { name: 'Open File' })
        const content = defaultItem.closest('[data-slot="dropdown-menu-content"]')
        expect(content).toHaveAttribute('data-state', 'open')

        await user.keyboard('{Escape}')
        expect(content).toHaveAttribute('data-state', 'closed')
        expect(defaultItem).toBeInTheDocument()

        fireEvent.click(defaultItem)
        await flushFrameAndMicrotasks()

        expect(loggerErrorSpy).not.toHaveBeenCalled()
        expect(mockOpenTarget).not.toHaveBeenCalled()
        expect(content).toHaveClass('data-[state=closed]:pointer-events-none')
      } finally {
        computedStyleSpy.mockRestore()
        loggerErrorSpy.mockRestore()
      }
    })

    it('dispatches external open once when the default-app item is double-clicked during the exit animation', async () => {
      const user = userEvent.setup()
      const loggerErrorSpy = vi.spyOn(loggerService, 'error').mockImplementation(() => {})
      const computedStyleSpy = mockMenuExitAnimation()

      try {
        renderWithProvider(
          <MessageReportArtifacts
            toolResponses={[
              artifactView({
                input: { artifacts: [{ path: '/workspace/report.pdf' }] }
              })
            ]}
          />
        )

        await user.click(screen.getByRole('button', { name: 'Open with report.pdf' }))
        const defaultItem = await screen.findByRole('menuitem', { name: 'Open File' })
        const content = defaultItem.closest('[data-slot="dropdown-menu-content"]')

        fireEvent.click(defaultItem)
        expect(content).toHaveAttribute('data-state', 'closed')
        fireEvent.click(defaultItem)
        await flushFrameAndMicrotasks()

        expect(loggerErrorSpy).not.toHaveBeenCalled()
        expect(mockOpenTarget).toHaveBeenCalledTimes(1)
        expect(mockOpenTarget).toHaveBeenCalledWith('/workspace/report.pdf', externalOpenTargets[0])
      } finally {
        computedStyleSpy.mockRestore()
        loggerErrorSpy.mockRestore()
      }
    })

    it('ignores retained default-app clicks after outside dismissal and in the context menu exit animation', async () => {
      const user = userEvent.setup()
      const loggerErrorSpy = vi.spyOn(loggerService, 'error').mockImplementation(() => {})
      const computedStyleSpy = mockMenuExitAnimation()

      try {
        renderWithProvider(
          <MessageReportArtifacts
            toolResponses={[
              artifactView({
                input: { artifacts: [{ path: '/workspace/report.pdf' }] }
              })
            ]}
          />
        )

        // Outside pointer dismissal of the Open with popup menu.
        await user.click(screen.getByRole('button', { name: 'Open with report.pdf' }))
        const popupItem = await screen.findByRole('menuitem', { name: 'Open File' })
        const popupContent = popupItem.closest('[data-slot="dropdown-menu-content"]')
        fireEvent.pointerDown(document.body)
        expect(popupContent).toHaveAttribute('data-state', 'closed')

        fireEvent.click(popupItem)
        await flushFrameAndMicrotasks()

        expect(loggerErrorSpy).not.toHaveBeenCalled()
        expect(mockOpenTarget).not.toHaveBeenCalled()

        // Escape dismissal of the right-click context menu.
        fireEvent.contextMenu(screen.getByText('report.pdf'))
        const contextItems = await screen.findAllByRole('menuitem', { name: 'Open File' })
        const contextItem = contextItems.find((el) => el.closest('[data-slot="context-menu-content"]'))
        expect(contextItem).toBeDefined()
        const contextContent = contextItem!.closest('[data-slot="context-menu-content"]')
        expect(contextContent).toHaveAttribute('data-state', 'open')

        await user.keyboard('{Escape}')
        expect(contextContent).toHaveAttribute('data-state', 'closed')
        fireEvent.click(contextItem!)
        await flushFrameAndMicrotasks()

        expect(loggerErrorSpy).not.toHaveBeenCalled()
        expect(mockOpenTarget).not.toHaveBeenCalled()
        expect(contextContent).toHaveClass('data-[state=closed]:pointer-events-none')
      } finally {
        computedStyleSpy.mockRestore()
        loggerErrorSpy.mockRestore()
      }
    })

    it('keeps multi-app open working while ignoring retained secondary-app clicks during close', async () => {
      const user = userEvent.setup()
      const loggerErrorSpy = vi.spyOn(loggerService, 'error').mockImplementation(() => {})
      const computedStyleSpy = mockMenuExitAnimation()
      const vscodeTarget: ExternalOpenTarget = { id: 'vscode', kind: 'application', name: 'VS Code' }
      const multiTargets: ExternalOpenTarget[] = [externalOpenTargets[0], vscodeTarget, externalOpenTargets[1]]

      try {
        await mockUseExternalOpenTargets.withImplementation(
          (targetPath: string, _pathKind: 'file' | 'directory', options?: { enabled?: boolean }) => ({
            data: options?.enabled
              ? { pathKind: 'file' as const, recommendedTargetId: 'system_default', targets: multiTargets }
              : undefined,
            error: undefined,
            targets: options?.enabled ? multiTargets : [],
            openTarget: (target: ExternalOpenTarget) => mockOpenTarget(targetPath, target)
          }),
          async () => {
            renderWithProvider(
              <MessageReportArtifacts
                toolResponses={[
                  artifactView({
                    input: { artifacts: [{ path: '/workspace/report.pdf' }] }
                  })
                ]}
              />
            )

            await user.click(screen.getByRole('button', { name: 'Open with report.pdf' }))
            const vscodeItem = await screen.findByRole('menuitem', { name: 'VS Code' })
            const content = vscodeItem.closest('[data-slot="dropdown-menu-content"]')

            fireEvent.click(vscodeItem)
            expect(content).toHaveAttribute('data-state', 'closed')
            fireEvent.click(vscodeItem)
            await flushFrameAndMicrotasks()

            expect(loggerErrorSpy).not.toHaveBeenCalled()
            expect(mockOpenTarget).toHaveBeenCalledTimes(1)
            expect(mockOpenTarget).toHaveBeenCalledWith('/workspace/report.pdf', vscodeTarget)
          }
        )
      } finally {
        computedStyleSpy.mockRestore()
        loggerErrorSpy.mockRestore()
      }
    })
  })
})

it.each(['running', 'error', 'aborted'] as const)('does not declare artifacts from %s calls', (phase) => {
  expect(
    getReportArtifactsViewModel([
      artifactView({
        id: 'nested',
        phase,
        input: { artifacts: [{ path: '/tmp/report.html' }] }
      })
    ])
  ).toBeNull()
})

it('does not treat a foreign MCP tool as an artifact declaration', () => {
  expect(
    getReportArtifactsViewModel([
      artifactView({
        id: 'nested',
        mcp: { serverId: 'foreign', serverName: 'foreign', toolName: 'report_artifacts', description: '' },
        input: { artifacts: [{ path: '/tmp/report.html' }] }
      })
    ])
  ).toBeNull()
})

it('keeps foreign artifact-named calls in the generic tool stream', () => {
  expect(
    isReportArtifactsToolResponse(
      artifactView({
        id: 'foreign',
        mcp: { serverId: 'foreign', serverName: 'foreign', toolName: 'report_artifacts', description: '' }
      })
    )
  ).toBe(false)
})

it('recognizes canonical cherry:report_artifacts calls even when wireName is generic Tool', () => {
  const canonicalView = {
    ...artifactView({ id: 'canon-report' }),
    identity: { toolCallId: 'canon-report', wireName: 'Tool', displayName: 'Tool', toolType: 'builtin' as const },
    canonical: {
      kind: 'custom' as const,
      customType: 'cherry:report_artifacts',
      payload: { toolName: 'report_artifacts', input: { artifacts: [{ path: 'dist/index.html' }] } },
      fallback: {
        kind: 'generic' as const,
        name: 'report_artifacts',
        title: 'Report Artifacts',
        category: 'file' as const
      }
    }
  }
  expect(isReportArtifactsToolResponse(canonicalView)).toBe(true)
})

describe('getLocalWrittenFilePaths', () => {
  it('collects deduplicated completed written files across canonical tools and Codex fileChange while skipping deletes and failures', () => {
    const paths = getLocalWrittenFilePaths([
      {
        type: 'dynamic-tool',
        toolCallId: 'acp-edit',
        toolName: 'Edit',
        state: 'output-available',
        input: { path: 'out/pelican.html' },
        output: {},
        callProviderMetadata: {
          cherry: {
            canonicalTool: {
              kind: 'generic',
              title: 'Edit HTML',
              category: 'file',
              status: 'completed',
              locations: [{ path: 'out/pelican.html' }],
              blocks: [{ type: 'diff', path: 'out/extra.css', newText: 'body{}' }]
            }
          }
        }
      },
      {
        type: 'dynamic-tool',
        toolCallId: 'acp-write-dup',
        toolName: 'Write',
        state: 'output-available',
        input: { path: 'out/pelican.html', content: '<html />' },
        output: {},
        callProviderMetadata: {
          cherry: {
            canonicalTool: {
              kind: 'write',
              filePath: 'out/pelican.html',
              content: '<html />',
              status: 'completed'
            }
          }
        }
      },
      {
        type: 'dynamic-tool',
        toolCallId: 'acp-failed',
        toolName: 'Edit',
        state: 'output-available',
        input: {},
        output: {},
        callProviderMetadata: {
          cherry: {
            canonicalTool: {
              kind: 'generic',
              title: 'Failed edit',
              category: 'file',
              status: 'failed',
              locations: [{ path: 'out/failed.html' }]
            }
          }
        }
      },
      {
        type: 'dynamic-tool',
        toolCallId: 'codex-fc',
        toolName: 'fileChange',
        state: 'output-available',
        input: {
          changes: [
            { path: 'src/created.ts', kind: { type: 'add' } },
            { path: 'src/deleted.ts', kind: { type: 'delete' } },
            { path: 'src/removed.ts', kind: 'delete' },
            { path: 'src/updated.ts', kind: 'update' }
          ]
        },
        output: { status: 'completed' }
      },
      {
        type: 'dynamic-tool',
        toolCallId: 'codex-declined',
        toolName: 'fileChange',
        state: 'output-available',
        input: { changes: [{ path: 'src/declined.ts', kind: 'add' }] },
        output: { status: 'declined' }
      },
      {
        type: 'dynamic-tool',
        toolCallId: 'codex-read-many',
        toolName: 'commandExecution',
        state: 'output-available',
        input: { command: 'cat src/a.ts src/b.ts' },
        output: {},
        callProviderMetadata: {
          cherry: {
            canonicalTool: {
              kind: 'generic',
              name: 'commandExecution',
              title: 'Read 2 files',
              category: 'file',
              status: 'completed',
              locations: [{ path: 'src/read-only-a.ts' }, { path: 'src/read-only-b.ts' }]
            }
          }
        }
      },
      {
        type: 'dynamic-tool',
        toolCallId: 'pending-write',
        toolName: 'Write',
        state: 'input-available',
        input: { path: 'out/in-progress.html' },
        callProviderMetadata: {
          cherry: { canonicalTool: { kind: 'write', filePath: 'out/in-progress.html' } }
        }
      },
      {
        type: 'dynamic-tool',
        toolCallId: 'external-write',
        toolName: 'Write',
        state: 'output-available',
        input: { path: 'out/external.html', content: '<html />' },
        output: {},
        callProviderMetadata: {
          cherry: {
            canonicalTool: { kind: 'write', filePath: 'out/external.html', content: '<html />' }
          }
        }
      }
    ] as any)

    expect(paths).toEqual([
      'out/extra.css',
      'out/pelican.html',
      'src/created.ts',
      'src/updated.ts',
      'out/external.html'
    ])
  })

  it('extracts canonical written paths and local Claude Code writes while ignoring non-local or failed writes', () => {
    const paths = getLocalWrittenFilePaths([
      {
        type: 'dynamic-tool',
        toolCallId: 'acp-raw-only',
        toolName: 'Edit',
        state: 'output-available',
        input: { TargetFile: 'out/raw-only.html' },
        output: {},
        callProviderMetadata: {
          cherry: {
            canonicalTool: {
              kind: 'edit',
              filePath: 'out/raw-only.html',
              status: 'completed'
            }
          }
        }
      },
      {
        type: 'dynamic-tool',
        toolCallId: 'claude-write',
        toolName: 'Write',
        state: 'output-available',
        input: { file_path: 'claude/index.html', content: '<h1>hi</h1>' },
        output: { ok: true },
        callProviderMetadata: { cherry: { localAgentProtocol: 'claude' } }
      },
      {
        type: 'dynamic-tool',
        toolCallId: 'claude-notebook',
        toolName: 'NotebookEdit',
        state: 'output-available',
        input: { notebook_path: 'claude/analysis.ipynb' },
        output: { ok: true },
        providerMetadata: { cherry: { localAgentProtocol: 'claude' } }
      },
      {
        type: 'dynamic-tool',
        toolCallId: 'claude-failed',
        toolName: 'Write',
        state: 'output-available',
        input: { file_path: 'claude/failed.html' },
        output: { isError: true },
        callProviderMetadata: { cherry: { localAgentProtocol: 'claude' } }
      },
      {
        type: 'dynamic-tool',
        toolCallId: 'non-local-write',
        toolName: 'Write',
        state: 'output-available',
        input: { file_path: 'ignored/non-local.html' },
        output: { ok: true }
      }
    ] as any)

    expect(paths).toEqual(['out/raw-only.html', 'claude/index.html', 'claude/analysis.ipynb'])
  })

  it('excludes deleted diff paths when canonical fileChange sets explicit writtenPaths', () => {
    const paths = getLocalWrittenFilePaths([
      {
        type: 'dynamic-tool',
        toolCallId: 'codex-canonical-delete-only',
        toolName: 'fileChange',
        state: 'output-available',
        input: { files: ['src/deleted-only.ts'] },
        output: { status: 'completed' },
        callProviderMetadata: {
          cherry: {
            canonicalTool: {
              kind: 'generic',
              name: 'fileChange',
              title: 'src/deleted-only.ts',
              category: 'file',
              status: 'completed',
              locations: [{ path: 'src/deleted-only.ts' }],
              writtenPaths: [],
              blocks: [{ type: 'diff', path: 'src/deleted-only.ts', oldText: 'old', newText: '' }]
            }
          }
        }
      },
      {
        type: 'dynamic-tool',
        toolCallId: 'codex-canonical-mixed',
        toolName: 'fileChange',
        state: 'output-available',
        input: { files: ['src/kept.ts', 'src/removed-mixed.ts'] },
        output: { status: 'completed' },
        callProviderMetadata: {
          cherry: {
            canonicalTool: {
              kind: 'generic',
              name: 'fileChange',
              title: 'Edit 2 files',
              category: 'file',
              status: 'completed',
              locations: [{ path: 'src/kept.ts' }, { path: 'src/removed-mixed.ts' }],
              writtenPaths: ['src/kept.ts'],
              blocks: [
                { type: 'diff', path: 'src/kept.ts', oldText: 'a', newText: 'b' },
                { type: 'diff', path: 'src/removed-mixed.ts', oldText: 'gone', newText: '' }
              ]
            }
          }
        }
      }
    ] as any)

    expect(paths).toEqual(['src/kept.ts'])
  })
})
