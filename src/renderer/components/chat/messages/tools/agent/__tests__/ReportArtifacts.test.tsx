import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement } from 'react'
import type * as ReactI18next from 'react-i18next'
import { SWRConfig } from 'swr'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { cacheService } from '@data/CacheService'
import { CommandMenuPresentationModeContext } from '@renderer/hooks/command'
import enUs from '@renderer/i18n/locales/en-us.json'
import { ipcApi } from '@renderer/ipc'
import { setInlineFilePathHomePath } from '@renderer/utils/filePath'
import type { ExternalOpenTarget, ExternalOpenTargetResult } from '@shared/types/externalApp'

import { MessageListProvider } from '../../../MessageListProvider'
import { defaultMessageRenderConfig, type MessageListProviderValue } from '../../../types'
import {
  getLocalWrittenFilePaths,
  getReportArtifactsViewModel,
  isReportArtifactsToolResponse,
  MessageReportArtifacts,
  type ReportArtifactsToolResponse
} from '../ReportArtifacts'

// The global UI mock does not implement DropdownMenuTrigger's asChild contract,
// so use the real menu primitives for these interaction tests.
vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

const externalOpenTargets = [
  { id: 'system_default', kind: 'system_default' },
  { id: 'file_manager', kind: 'file_manager' }
] satisfies ExternalOpenTarget[]
const alternateTarget = {
  id: 'app:photo-viewer',
  kind: 'application',
  name: 'Photo Viewer'
} satisfies ExternalOpenTarget
const defaultTargetList: ExternalOpenTargetResult = {
  pathKind: 'file',
  recommendedTargetId: 'system_default',
  targets: externalOpenTargets
}
const multiTargetList = { ...defaultTargetList, targets: [...externalOpenTargets, alternateTarget] }
const metadata = {
  kind: 'file',
  type: 'unknown',
  size: 1,
  createdAt: 1,
  modifiedAt: 1,
  mime: 'application/octet-stream'
}

const { listTargets, getMetadata, launchTarget, showNativePopup } = vi.hoisted(() => ({
  listTargets: vi.fn(),
  getMetadata: vi.fn(),
  launchTarget: vi.fn(),
  showNativePopup: vi.fn()
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: vi.fn(async (channel, input) => {
      if (channel === 'external_app.target.list') return listTargets(input)
      if (channel === 'file.get_metadata') return getMetadata(input)
      if (channel === 'external_app.target.open') return launchTarget(input)
      if (channel === 'command.show_native_popup_menu') return showNativePopup(input)
    })
  }
}))

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({
    t: (key: string, options?: { format?: string; count?: number; path?: string }) => {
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
      if (key === 'chat.input.tools.open_file_error') return messages[key].replace('{{path}}', options?.path ?? '')
      if (key === 'chat.input.tools.open_preview') return 'Open preview'
      if (key === 'chat.input.tools.open_with') return 'Open with'
      if (key === 'chat.input.tools.file_not_found') return 'File not found'
      if (key === 'agent.session.file_manager.finder') return 'Finder'
      return messages[key] ?? key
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

  return render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <MessageListProvider value={value}>{ui}</MessageListProvider>
    </SWRConfig>
  )
}

function renderOutputs(paths: string[], actions?: MessageListProviderValue['actions'], menuStyle?: 'native') {
  const report: ReportArtifactsToolResponse = {
    id: 'report',
    toolCallId: 'report',
    tool: { id: 'report-artifacts', name: 'report_artifacts', type: 'builtin' },
    status: 'done',
    arguments: { artifacts: paths.map((path) => ({ path })) }
  }
  return renderWithProvider(
    <CommandMenuPresentationModeContext value={menuStyle}>
      <MessageReportArtifacts toolResponses={[report]} />
    </CommandMenuPresentationModeContext>,
    actions
  )
}

describe('MessageReportArtifacts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockCacheUtils.resetMocks()
    listTargets.mockReset().mockResolvedValue(defaultTargetList)
    getMetadata.mockReset().mockResolvedValue(metadata)
    launchTarget.mockReset().mockResolvedValue(undefined)
    setInlineFilePathHomePath(undefined)
  })

  it.each([1, 3])('keeps all %i deliverables accessible without a disclosure control', (count) => {
    renderWithProvider(
      <MessageReportArtifacts
        toolResponses={[
          {
            id: 'small-list',
            toolCallId: 'small-list',
            tool: { id: 'report-artifacts', name: 'report_artifacts', type: 'builtin' },
            status: 'done',
            arguments: { artifacts: Array.from({ length: count }, (_, index) => ({ path: `dist/file-${index}.md` })) }
          }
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
          {
            id: 'large-list',
            toolCallId: 'large-list',
            tool: { id: 'report-artifacts', name: 'report_artifacts', type: 'builtin' },
            status: 'done',
            arguments: { artifacts: Array.from({ length: count }, (_, index) => ({ path: `dist/file-${index}.md` })) }
          }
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
          {
            id: 'tool-call-1',
            toolCallId: 'tool-call-1',
            tool: { id: 'report-artifacts', name: 'report_artifacts', type: 'builtin' },
            status: 'done',
            arguments: {
              summary: 'Created final outputs',
              artifacts: [{ path: 'dist/report.md', description: 'Report' }]
            },
            response: 'Recorded 1 artifact(s).'
          }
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
          {
            id: 'file-type-test',
            toolCallId: 'file-type-test',
            tool: { id: 'report-artifacts', name: 'report_artifacts', type: 'builtin' },
            status: 'done',
            arguments: { artifacts: [{ path: `/folder.with.dots/${fileName}` }] }
          }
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
          {
            id: 'tool-call-1',
            toolCallId: 'tool-call-1',
            tool: { id: 'report-artifacts', name: 'report_artifacts', type: 'builtin' },
            status: 'done',
            arguments: {
              summary: 'First summary',
              artifacts: [{ path: 'dist/report.md', description: 'Draft' }]
            }
          },
          {
            id: 'tool-call-2',
            toolCallId: 'tool-call-2',
            tool: { id: 'report-artifacts', name: 'report_artifacts', type: 'builtin' },
            status: 'done',
            arguments: {
              summary: 'Final summary',
              artifacts: [{ path: 'dist/report.md', description: 'Final report' }]
            }
          }
        ]}
      />
    )

    expect(screen.getAllByRole('button', { name: 'Preview report.md' })).toHaveLength(1)
  })

  it('previews on card click and opens externally from the open-with menu', async () => {
    listTargets.mockResolvedValue(multiTargetList)
    const user = userEvent.setup()
    const openArtifactFile = vi.fn().mockResolvedValue(undefined)

    renderWithProvider(
      <MessageReportArtifacts
        toolResponses={[
          {
            id: 'tool-call-1',
            toolCallId: 'tool-call-1',
            tool: { id: 'report-artifacts', name: 'report_artifacts', type: 'builtin' },
            status: 'done',
            arguments: {
              artifacts: [{ path: 'dist/report（终稿·含批注）.docx' }]
            }
          }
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

    await user.click(await screen.findByRole('button', { name: 'Open with report（终稿·含批注）.docx' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Default app' }))
    await waitFor(() => {
      expect(launchTarget).toHaveBeenCalledWith({
        targetPath: artifactPath,
        pathKind: 'file',
        targetId: 'system_default'
      })
    })
  })

  it('resolves home-relative artifact paths before previewing or opening externally', async () => {
    const user = userEvent.setup()
    const openArtifactFile = vi.fn().mockResolvedValue(undefined)
    setInlineFilePathHomePath('/Users/alice')

    renderWithProvider(
      <MessageReportArtifacts
        toolResponses={[
          {
            id: 'tool-call-1',
            toolCallId: 'tool-call-1',
            tool: { id: 'report-artifacts', name: 'report_artifacts', type: 'builtin' },
            status: 'done',
            arguments: {
              artifacts: [{ path: '~/Desktop/report.html' }]
            }
          }
        ]}
      />,
      { openArtifactFile }
    )

    fireEvent.click(screen.getByRole('button', { name: 'Preview report.html' }))
    await waitFor(() => {
      expect(openArtifactFile).toHaveBeenCalledWith('/Users/alice/Desktop/report.html')
    })

    await user.click(screen.getByRole('button', { name: 'Open report.html' }))
    await waitFor(() => {
      expect(launchTarget).toHaveBeenCalledWith({
        targetPath: '/Users/alice/Desktop/report.html',
        pathKind: 'file',
        targetId: 'system_default'
      })
    })
  })

  it('reveals an artifact while the external application list is still loading', async () => {
    const user = userEvent.setup()
    const { promise, resolve } = Promise.withResolvers<ExternalOpenTargetResult>()
    listTargets.mockReturnValue(promise)
    renderOutputs(['/workspace/report.md'])

    fireEvent.contextMenu(screen.getByRole('button', { name: 'Preview report.md' }))
    await user.click(await screen.findByRole('menuitem', { name: /Finder/ }))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('file.show_in_folder', {
        kind: 'path',
        path: '/workspace/report.md'
      })
    )
    await act(async () => resolve(defaultTargetList))
  })

  it('opens a single eligible app directly and remembers it without a chevron', async () => {
    const user = userEvent.setup()
    const targetPath = '/workspace/cover.JPG'
    renderOutputs([targetPath])

    const openButtons = screen.getAllByRole('button', { name: 'Open cover.JPG' })
    expect(openButtons).toHaveLength(1)
    expect(openButtons[0]).toHaveTextContent('Open')
    await user.click(openButtons[0])

    expect(launchTarget).toHaveBeenCalledExactlyOnceWith({ targetPath, pathKind: 'file', targetId: 'system_default' })
    expect(cacheService.getPersist('external_app.target.preferences')).toEqual({ 'file:jpg': 'system_default' })
    expect(screen.queryByRole('button', { name: 'Open with cover.JPG' })).not.toBeInTheDocument()
  })

  it('launches an alternate from the menu and uses it for the next JPEG', async () => {
    const user = userEvent.setup()
    listTargets.mockResolvedValue(multiTargetList)
    renderOutputs(['/workspace/first.JPG', '/workspace/second.jpg'])

    await user.click(await screen.findByRole('button', { name: 'Open with first.JPG' }))
    const menu = screen.getByRole('menu')
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(2)
    expect(within(menu).getByRole('menuitem', { name: 'Default app' })).toBeInTheDocument()
    await user.click(within(menu).getByRole('menuitem', { name: 'Photo Viewer' }))
    await waitFor(() =>
      expect(launchTarget).toHaveBeenCalledExactlyOnceWith({
        targetPath: '/workspace/first.JPG',
        pathKind: 'file',
        targetId: alternateTarget.id
      })
    )
    expect(cacheService.getPersist('external_app.target.preferences')).toEqual({ 'file:jpg': alternateTarget.id })

    await user.click(screen.getByRole('button', { name: 'Open second.jpg' }))
    expect(launchTarget).toHaveBeenCalledTimes(2)
    expect(launchTarget).toHaveBeenLastCalledWith({
      targetPath: '/workspace/second.jpg',
      pathKind: 'file',
      targetId: alternateTarget.id
    })
  })

  it('opens exactly once after a cold click waits for the path-based list', async () => {
    const user = userEvent.setup()
    const { promise, resolve } = Promise.withResolvers<ExternalOpenTargetResult>()
    listTargets.mockReturnValue(promise)
    const openArtifactFile = vi.fn()
    const targetPath = '/workspace/cold.jpg'
    renderOutputs([targetPath], { openArtifactFile })

    expect(screen.queryByRole('button', { name: 'Open with cold.jpg' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Open cold.jpg' }))
    expect(launchTarget).not.toHaveBeenCalled()
    await act(async () => resolve(defaultTargetList))

    expect(listTargets).toHaveBeenCalledExactlyOnceWith({ targetPath, pathKind: 'file' })
    expect(launchTarget).toHaveBeenCalledExactlyOnceWith({ targetPath, pathKind: 'file', targetId: 'system_default' })
    expect(openArtifactFile).not.toHaveBeenCalled()
  })

  it('uses the Native menu style for eligible app choices', async () => {
    const user = userEvent.setup()
    const targetPath = '/workspace/report.jpg'
    listTargets.mockResolvedValue(multiTargetList)
    showNativePopup.mockResolvedValue({ type: 'custom', id: `artifact.open-target.${alternateTarget.id}` })
    renderOutputs([targetPath], {}, 'native')

    await user.click(await screen.findByRole('button', { name: 'Open with report.jpg' }))

    expect(showNativePopup).toHaveBeenCalledTimes(1)
    expect(showNativePopup.mock.calls[0][0].model.items.map((item: { label: string }) => item.label)).toEqual([
      'Default app',
      'Photo Viewer'
    ])
    expect(getMetadata).toHaveBeenCalledExactlyOnceWith({ kind: 'path', path: targetPath })
    expect(launchTarget).toHaveBeenCalledExactlyOnceWith({ targetPath, pathKind: 'file', targetId: alternateTarget.id })
  })

  it.each(['primary', 'chevron', 'context menu'] as const)(
    'reports a missing output from the %s without launching or writing a preference',
    async (action) => {
      const user = userEvent.setup()
      const notifyError = vi.fn()
      const targetPath = '/workspace/dist/deleted.JPG'
      cacheService.setPersist('external_app.target.preferences', { 'file:jpg': alternateTarget.id })
      vi.mocked(cacheService.setPersist).mockClear()
      listTargets.mockResolvedValue(multiTargetList)
      renderOutputs(['dist/deleted.JPG'], { notifyError, resolvePath: (path) => `/workspace/${path}` })
      const chevron = await screen.findByRole('button', { name: 'Open with deleted.JPG' })
      getMetadata.mockResolvedValue(null)

      if (action === 'primary') {
        await user.click(screen.getByRole('button', { name: 'Open deleted.JPG' }))
      } else {
        if (action === 'chevron') await user.click(chevron)
        else fireEvent.contextMenu(screen.getByRole('button', { name: 'Preview deleted.JPG' }))
        await user.click(await screen.findByRole('menuitem', { name: 'Photo Viewer' }))
      }

      await waitFor(() => expect(notifyError).toHaveBeenCalledWith(`Failed to open file: ${targetPath}`))
      expect(getMetadata).toHaveBeenCalledExactlyOnceWith({ kind: 'path', path: targetPath })
      expect(launchTarget).not.toHaveBeenCalled()
      expect(cacheService.setPersist).not.toHaveBeenCalled()
      expect(cacheService.getPersist('external_app.target.preferences')).toEqual({ 'file:jpg': alternateTarget.id })
    }
  )

  it('keeps Preview, Open, and the app menu keyboard-accessible and restores focus on Escape', async () => {
    const user = userEvent.setup()
    const openArtifactFile = vi.fn()
    const targetPath = '/workspace/report.html'
    listTargets.mockResolvedValue(multiTargetList)
    renderOutputs([targetPath], { openArtifactFile })
    const chevron = await screen.findByRole('button', { name: 'Open with report.html' })

    await user.tab()
    expect(screen.getByRole('button', { name: 'Preview report.html' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(openArtifactFile).toHaveBeenCalledExactlyOnceWith(targetPath)
    expect(launchTarget).not.toHaveBeenCalled()

    await user.tab()
    expect(screen.getByRole('button', { name: 'Open report.html' })).toHaveFocus()
    await user.keyboard(' ')
    expect(launchTarget).toHaveBeenCalledExactlyOnceWith({ targetPath, pathKind: 'file', targetId: 'system_default' })

    await user.tab()
    expect(chevron).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('menuitem', { name: 'Default app' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Photo Viewer' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    await waitFor(() => expect(chevron).toHaveFocus())
    expect(launchTarget).toHaveBeenCalledTimes(1)

    await user.keyboard('{Enter}')
    expect(await screen.findByRole('menuitem', { name: 'Default app' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Photo Viewer' })).toHaveFocus()
    await user.keyboard('{Enter}')
    await waitFor(() => {
      expect(launchTarget).toHaveBeenCalledTimes(2)
      expect(launchTarget).toHaveBeenLastCalledWith({ targetPath, pathKind: 'file', targetId: alternateTarget.id })
    })
  })

  it('falls back to the first eligible app when the remembered and recommended targets only reveal files', async () => {
    const user = userEvent.setup()
    const targetPath = '/workspace/README'
    cacheService.setPersist('external_app.target.preferences', { 'file:no_extension': 'file_manager' })
    listTargets.mockResolvedValue({
      ...multiTargetList,
      recommendedTargetId: 'file_manager',
      targets: [externalOpenTargets[1], alternateTarget, externalOpenTargets[0]]
    })
    renderOutputs([targetPath])

    await user.click(screen.getByRole('button', { name: 'Open README' }))

    expect(launchTarget).toHaveBeenCalledExactlyOnceWith({
      targetPath,
      pathKind: 'file',
      targetId: alternateTarget.id
    })
    expect(cacheService.getPersist('external_app.target.preferences')).toEqual({
      'file:no_extension': alternateTarget.id
    })
  })

  it('opens a reported directory in the file manager and remembers it in directory scope', async () => {
    const user = userEvent.setup()
    const targetPath = '/workspace/output'
    cacheService.setPersist('external_app.target.preferences', { 'file:jpg': alternateTarget.id })
    listTargets.mockResolvedValue({
      pathKind: 'directory',
      recommendedTargetId: 'file_manager',
      targets: [externalOpenTargets[1]]
    } satisfies ExternalOpenTargetResult)
    getMetadata.mockResolvedValue({ kind: 'directory', size: 0, createdAt: 1, modifiedAt: 1 })
    renderOutputs([targetPath])

    await user.click(screen.getByRole('button', { name: 'Open output' }))

    expect(launchTarget).toHaveBeenCalledExactlyOnceWith({
      targetPath,
      pathKind: 'directory',
      targetId: 'file_manager'
    })
    expect(cacheService.getPersist('external_app.target.preferences')).toEqual({
      'file:jpg': alternateTarget.id,
      directory: 'file_manager'
    })
    expect(screen.queryByRole('button', { name: 'Open with output' })).not.toBeInTheDocument()
  })

  it('keeps Preview and Reveal available when a file has no eligible opening app', async () => {
    const user = userEvent.setup()
    const openArtifactFile = vi.fn()
    const targetPath = '/workspace/restricted.exe'
    const { promise, resolve } = Promise.withResolvers<ExternalOpenTargetResult>()
    listTargets.mockReturnValue(promise)
    renderOutputs([targetPath], { openArtifactFile })
    await act(async () =>
      resolve({ pathKind: 'file', recommendedTargetId: 'file_manager', targets: [externalOpenTargets[1]] })
    )

    expect(screen.queryByRole('button', { name: /^Open/ })).not.toBeInTheDocument()
    const preview = screen.getByRole('button', { name: 'Preview restricted.exe' })
    await user.click(preview)
    expect(openArtifactFile).toHaveBeenCalledExactlyOnceWith(targetPath)
    fireEvent.contextMenu(preview)
    await user.click(await screen.findByRole('menuitem', { name: /Finder/ }))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('file.show_in_folder', { kind: 'path', path: targetPath })
    )
    expect(launchTarget).not.toHaveBeenCalled()
  })

  it.each([null, metadata])('checks a cold Open when discovery returns only Reveal (%s)', async (fileMetadata) => {
    const user = userEvent.setup()
    const notifyError = vi.fn()
    const targetPath = '/workspace/restricted.exe'
    const { promise, resolve } = Promise.withResolvers<ExternalOpenTargetResult>()
    listTargets.mockReturnValue(promise)
    getMetadata.mockResolvedValue(fileMetadata)
    renderOutputs([targetPath], { notifyError })

    await user.click(screen.getByRole('button', { name: 'Open restricted.exe' }))
    await act(async () =>
      resolve({ pathKind: 'file', recommendedTargetId: 'file_manager', targets: [externalOpenTargets[1]] })
    )

    if (fileMetadata) expect(notifyError).not.toHaveBeenCalled()
    else expect(notifyError).toHaveBeenCalledExactlyOnceWith(`Failed to open file: ${targetPath}`)
    expect(getMetadata).toHaveBeenCalledExactlyOnceWith({ kind: 'path', path: targetPath })
    expect(launchTarget).not.toHaveBeenCalled()
    expect(cacheService.setPersist).not.toHaveBeenCalled()
  })

  it('keeps relative-path preview available without sending external requests when the path cannot resolve', async () => {
    const user = userEvent.setup()
    const openArtifactFile = vi.fn()
    renderOutputs(['dist/report.html'], { openArtifactFile })

    expect(screen.queryByRole('button', { name: 'Open report.html' })).not.toBeInTheDocument()
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Preview report.html' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Preview' }))
    await waitFor(() => expect(openArtifactFile).toHaveBeenCalledExactlyOnceWith('dist/report.html'))
    expect(ipcApi.request).not.toHaveBeenCalled()
  })

  it.each(['metadata lookup', 'launch'] as const)(
    'reports a rejected %s and keeps the previous preference',
    async (failure) => {
      const user = userEvent.setup()
      const notifyError = vi.fn()
      const targetPath = '/workspace/report.jpg'
      cacheService.setPersist('external_app.target.preferences', { 'file:jpg': 'system_default' })
      vi.mocked(cacheService.setPersist).mockClear()
      listTargets.mockResolvedValue(multiTargetList)
      if (failure === 'metadata lookup') getMetadata.mockRejectedValue(new Error('Request failed'))
      else launchTarget.mockRejectedValue(new Error('Launch failed'))
      renderOutputs([targetPath], { notifyError })

      await user.click(await screen.findByRole('button', { name: 'Open with report.jpg' }))
      await user.click(screen.getByRole('menuitem', { name: 'Photo Viewer' }))

      await waitFor(() => expect(notifyError).toHaveBeenCalledExactlyOnceWith(`Failed to open file: ${targetPath}`))
      expect(launchTarget).toHaveBeenCalledTimes(failure === 'metadata lookup' ? 0 : 1)
      expect(cacheService.setPersist).not.toHaveBeenCalled()
      expect(cacheService.getPersist('external_app.target.preferences')).toEqual({ 'file:jpg': 'system_default' })
    }
  )

  it('runs artifact actions from the right-click context menu', async () => {
    const user = userEvent.setup()
    const copyText = vi.fn().mockResolvedValue(undefined)

    renderWithProvider(
      <MessageReportArtifacts
        toolResponses={[
          {
            id: 'tool-call-1',
            toolCallId: 'tool-call-1',
            tool: { id: 'report-artifacts', name: 'report_artifacts', type: 'builtin' },
            status: 'done',
            arguments: {
              artifacts: [{ path: '/workspace/dist/report.md' }]
            }
          }
        ]}
      />,
      { copyText }
    )

    const previewButton = screen.getByRole('button', { name: 'Preview report.md' })
    expect(previewButton).toHaveAttribute('aria-disabled', 'true')
    expect(previewButton).not.toBeDisabled()

    const openContextMenu = () => fireEvent.contextMenu(screen.getByText('report.md'))

    openContextMenu()
    await user.click(await screen.findByRole('menuitem', { name: 'Default app' }))
    openContextMenu()
    await user.click(await screen.findByRole('menuitem', { name: /Finder/ }))
    openContextMenu()
    await user.click(await screen.findByRole('menuitem', { name: 'Copy' }))

    await waitFor(() => {
      expect(launchTarget).toHaveBeenCalledWith({
        targetPath: '/workspace/dist/report.md',
        pathKind: 'file',
        targetId: 'system_default'
      })
      expect(ipcApi.request).toHaveBeenCalledWith('file.show_in_folder', {
        kind: 'path',
        path: '/workspace/dist/report.md'
      })
      expect(copyText).toHaveBeenCalledWith('/workspace/dist/report.md', { successMessage: 'Copied' })
    })
  })
})

it.each(['invoking', 'error', 'cancelled'] as const)('does not declare artifacts from %s calls', (status) => {
  expect(
    getReportArtifactsViewModel([
      {
        id: 'nested',
        toolCallId: 'nested',
        tool: { id: 'artifact', name: 'report_artifacts', type: 'builtin' },
        status,
        arguments: { artifacts: [{ path: '/tmp/report.html' }] }
      }
    ])
  ).toBeNull()
})

it('does not treat a foreign MCP tool as an artifact declaration', () => {
  expect(
    getReportArtifactsViewModel([
      {
        id: 'nested',
        toolCallId: 'nested',
        tool: {
          id: 'artifact',
          name: 'report_artifacts',
          type: 'mcp',
          serverId: 'foreign',
          serverName: 'foreign',
          description: '',
          inputSchema: { type: 'object' }
        },
        status: 'done',
        arguments: { artifacts: [{ path: '/tmp/report.html' }] }
      }
    ])
  ).toBeNull()
})

it('keeps foreign artifact-named calls in the generic tool stream', () => {
  expect(
    isReportArtifactsToolResponse({
      id: 'foreign',
      arguments: {},
      toolCallId: 'foreign',
      status: 'done',
      tool: {
        id: 'foreign',
        name: 'report_artifacts',
        type: 'mcp',
        serverId: 'foreign',
        serverName: 'foreign',
        description: '',
        inputSchema: { type: 'object' }
      }
    })
  ).toBe(false)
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
