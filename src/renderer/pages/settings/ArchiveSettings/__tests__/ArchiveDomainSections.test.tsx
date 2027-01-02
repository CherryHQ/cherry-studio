// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentType } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { dataApiService } from '@renderer/data/DataApiService'
import type * as DataApiHooks from '@renderer/data/hooks/useDataApi'
import enUs from '@renderer/i18n/locales/en-us.json'
import i18n from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

import type { PendingPermanentDelete } from '../ArchiveSection'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

const mocks = vi.hoisted(() => ({
  pagesByPath: new Map<string, Array<{ items: unknown[]; nextCursor?: string }>>(),
  paginatedItemsByPath: new Map<string, unknown[]>(),
  mutate: vi.fn(),
  refresh: vi.fn().mockResolvedValue(undefined),
  invalidate: vi.fn().mockResolvedValue(undefined),
  ipcRequest: vi.fn(),
  openRoute: vi.fn()
}))

vi.mock('@renderer/data/hooks/useDataApi', async () => ({
  useInfiniteQuery: (path: string) => ({
    pages: mocks.pagesByPath.get(path) ?? [],
    isLoading: false,
    isRefreshing: false,
    error: undefined,
    hasNext: false,
    loadNext: vi.fn(),
    refresh: mocks.refresh
  }),
  useInfiniteFlatItems: (pages: Array<{ items: unknown[] }>) => pages.flatMap((page) => page.items),
  usePaginatedQuery: (path: string) => ({
    items: mocks.paginatedItemsByPath.get(path) ?? [],
    total: mocks.paginatedItemsByPath.get(path)?.length ?? 0,
    page: 1,
    isLoading: false,
    error: undefined,
    hasNext: false,
    hasPrev: false,
    nextPage: vi.fn(),
    prevPage: vi.fn(),
    refresh: mocks.refresh
  }),
  useDataChange: (await import('@renderer/data/hooks/useDataChange')).useDataChange,
  useInvalidateCache: () => mocks.invalidate,
  useWriteCache: (await vi.importActual<typeof DataApiHooks>('@renderer/data/hooks/useDataApi')).useWriteCache,
  useMutation: (method: string, path: string) => ({
    trigger: (args?: unknown) => mocks.mutate(method, path, args)
  })
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: (...args: unknown[]) => mocks.ipcRequest(...args) }
}))

vi.mock('@renderer/services/mainWindowNavigation', () => ({
  openRoute: (...args: unknown[]) => mocks.openRoute(...args)
}))

const {
  AgentArchiveSection,
  AssistantArchiveSection,
  FileArchiveSection,
  PaintingArchiveSection,
  SessionArchiveSection,
  TopicArchiveSection
} = await import('../ArchiveDomainSections')

function deletedTopic(id: string, name: string) {
  return { id, name, deletedAt: '2026-08-01T00:00:00.000Z' }
}

/** `/archives` entry shape; `entityId` is what the section hands to the domain actions. */
function archivedEntry(domain: string, id: string, name: string) {
  return { id, entityId: id, domain, name, parentName: null, deletedAt: '2026-08-01T00:00:00.000Z' }
}

function deletedFile(id: string, name: string) {
  return {
    id,
    name,
    ext: 'md',
    origin: 'internal',
    deletedAt: 1_750_000_000_000
  }
}

type DomainSection = ComponentType<{
  retentionDays: number
  isBatchMode: boolean
  isPermanentDeleting: boolean
  onRequestDelete: (request: PendingPermanentDelete) => void
}>

interface DataDomainCase {
  label: string
  Component: DomainSection
  listPath: string
  deletePath: string
  paginated: boolean
  makeRecord: (id: string, name: string) => Record<string, unknown>
}

const dataDomainCases: DataDomainCase[] = [
  {
    label: 'Topic',
    Component: TopicArchiveSection,
    listPath: '/archives',
    deletePath: '/topics/:id',
    paginated: false,
    makeRecord: (id, name) => archivedEntry('topics', id, name)
  },
  {
    label: 'Assistant',
    Component: AssistantArchiveSection,
    listPath: '/assistants',
    deletePath: '/assistants/:id',
    paginated: true,
    makeRecord: deletedTopic
  },
  {
    label: 'Painting',
    Component: PaintingArchiveSection,
    listPath: '/paintings',
    deletePath: '/paintings/:id',
    paginated: false,
    makeRecord: (id, name) => ({
      id,
      prompt: name,
      files: { input: [], output: [] },
      deletedAt: '2026-08-01T00:00:00.000Z'
    })
  }
]

function setDomainRecords(testCase: DataDomainCase, records: Record<string, unknown>[]) {
  if (testCase.paginated) mocks.paginatedItemsByPath.set(testCase.listPath, records)
  else mocks.pagesByPath.set(testCase.listPath, [{ items: records }])
}

async function runPendingRequest(pending: PendingPermanentDelete | undefined) {
  if (!pending) throw new Error('Permanent-delete request was not created')
  let outcome
  await act(async () => {
    outcome = await pending.run(pending.items)
  })
  return outcome
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  MockUsePreferenceUtils.resetMocks()
  MockDataApiUtils.resetMocks()
  mocks.pagesByPath.clear()
  mocks.paginatedItemsByPath.clear()
  mocks.mutate.mockReset().mockResolvedValue(undefined)
  mocks.refresh.mockReset().mockResolvedValue(undefined)
  mocks.invalidate.mockReset().mockResolvedValue(undefined)
  mocks.ipcRequest.mockReset()
  mocks.openRoute.mockReset()
  vi.mocked(dataApiService.get).mockReset()
})

describe('Archive domain batch adapters', () => {
  it.each([
    {
      path: '/assistants',
      Component: AssistantArchiveSection,
      preference: 'assistant.icon_type',
      fields: { emoji: '🔭' }
    },
    {
      path: '/agents',
      Component: AgentArchiveSection,
      preference: 'agent.icon_type',
      fields: { configuration: { avatar: '🔭' } }
    }
  ] as const)('preserves the original avatar in $path', ({ path, Component, preference, fields }) => {
    MockUsePreferenceUtils.setPreferenceValue(preference, 'emoji')
    mocks.paginatedItemsByPath.set(path, [{ ...deletedTopic('owner-1', 'Astronomer'), ...fields }])

    render(<Component retentionDays={30} isBatchMode={false} isPermanentDeleting={false} onRequestDelete={vi.fn()} />)

    expect(screen.getByText('Astronomer')).toBeVisible()
    expect(screen.getAllByText('🔭')[0]).toBeVisible()
  })

  it('loads only the first output thumbnail of each painting in one batch', async () => {
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true)
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(100)
    mocks.pagesByPath.set('/paintings', [
      {
        items: [
          {
            ...deletedTopic('painting-1', ''),
            prompt: 'Mountains',
            files: { input: ['input-1'], output: ['output-1', 'output-2'] }
          },
          { ...deletedTopic('painting-2', ''), prompt: 'Ocean', files: { input: [], output: ['output-3'] } }
        ]
      }
    ])
    mocks.ipcRequest.mockResolvedValue({ 'output-1': '/tmp/mountain view.png', 'output-3': '/tmp/ocean.png' })

    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <PaintingArchiveSection
          retentionDays={30}
          isBatchMode={false}
          isPermanentDeleting={false}
          onRequestDelete={vi.fn()}
        />
      </SWRConfig>
    )

    await waitFor(() => expect(screen.getAllByAltText('')).toHaveLength(2))
    expect(screen.getAllByAltText('').map((image) => image.getAttribute('src'))).toEqual([
      'file:///tmp/mountain%20view.png',
      'file:///tmp/ocean.png'
    ])
    expect(mocks.ipcRequest).toHaveBeenCalledExactlyOnceWith('file.batch_get_physical_paths', {
      ids: ['output-1', 'output-3']
    })
  })

  it('keeps painting restoration available when thumbnail loading fails', async () => {
    const user = userEvent.setup()
    mocks.pagesByPath.set('/paintings', [
      {
        items: [
          { ...deletedTopic('painting-1', ''), prompt: 'Mountains', files: { input: [], output: ['missing-output'] } }
        ]
      }
    ])
    mocks.ipcRequest.mockRejectedValue(new Error('File unavailable'))

    render(
      <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}>
        <PaintingArchiveSection
          retentionDays={30}
          isBatchMode={false}
          isPermanentDeleting={false}
          onRequestDelete={vi.fn()}
        />
      </SWRConfig>
    )

    await waitFor(() => expect(mocks.ipcRequest).toHaveBeenCalled())
    expect(screen.getByText('Mountains')).toBeVisible()
    expect(screen.queryByAltText('')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Restore' }))
    await waitFor(() =>
      expect(mocks.mutate).toHaveBeenCalledWith('POST', '/paintings/:id/restore', {
        params: { id: 'painting-1' }
      })
    )
  })

  it('restores an Agent through lifecycle IPC and refreshes its resources', async () => {
    const user = userEvent.setup()
    mocks.paginatedItemsByPath.set('/agents', [
      { id: 'agent-1', name: 'Agent one', deletedAt: '2026-08-01T00:00:00.000Z' }
    ])
    render(
      <AgentArchiveSection
        retentionDays={30}
        isBatchMode={false}
        isPermanentDeleting={false}
        onRequestDelete={vi.fn()}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Restore' }))
    await waitFor(() => expect(mocks.ipcRequest).toHaveBeenCalledWith('ai.agent.restore', { agentId: 'agent-1' }))
    expect(mocks.invalidate).toHaveBeenCalledWith(['/agents', '/agents/agent-1'])
  })

  describe('restoring an archived Cherry Assistant while another is active', () => {
    const explanation = enUs['settings.data.trash.restore.assistant_already_active']

    beforeEach(() => {
      mocks.paginatedItemsByPath.set('/agents', [
        { id: 'old-assistant', name: 'Old Assistant', deletedAt: '2026-08-01T00:00:00.000Z' },
        { id: 'writer', name: 'Writer', deletedAt: '2026-08-01T00:00:00.000Z' }
      ])
      mocks.ipcRequest.mockImplementation(async (_route: string, { agentId }: { agentId: string }) => {
        if (agentId === 'old-assistant') {
          throw new IpcError(aiErrorCodes.AI_AGENT_BUILTIN_ALREADY_ACTIVE, 'already active')
        }
        return { id: agentId }
      })
    })

    it('explains the refusal', async () => {
      render(
        <AgentArchiveSection
          retentionDays={30}
          isBatchMode={false}
          isPermanentDeleting={false}
          onRequestDelete={vi.fn()}
        />
      )

      await userEvent.setup().click(screen.getAllByRole('button', { name: 'Restore' })[0])

      await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith(explanation))
      expect(toast.success).not.toHaveBeenCalled()
    })

    it('explains it in a batch too and keeps the refused item selected', async () => {
      const user = userEvent.setup()
      render(
        <AgentArchiveSection retentionDays={30} isBatchMode isPermanentDeleting={false} onRequestDelete={vi.fn()} />
      )

      await user.click(screen.getByRole('checkbox', { name: 'Select all visible items' }))
      await user.click(screen.getByRole('button', { name: 'Restore 2' }))

      await waitFor(() =>
        expect(toast.warning).toHaveBeenCalledExactlyOnceWith({
          title: 'Restored 1 item; 1 failed',
          description: explanation
        })
      )
      expect(screen.getByRole('checkbox', { name: 'Select Old Assistant' })).toBeChecked()
      expect(screen.getByRole('checkbox', { name: 'Select Writer' })).not.toBeChecked()
    })
  })

  it('restores a Session through its lifecycle IPC command', async () => {
    const user = userEvent.setup()
    mocks.pagesByPath.set('/archives', [{ items: [archivedEntry('sessions', 'session-1', 'Session one')] }])
    mocks.ipcRequest.mockResolvedValue({ id: 'session-1' })

    render(
      <SessionArchiveSection
        retentionDays={30}
        isBatchMode={false}
        isPermanentDeleting={false}
        onRequestDelete={vi.fn()}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Restore' }))

    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('ai.agent.session.restore', { sessionId: 'session-1' })
    )
    expect(mocks.invalidate).toHaveBeenCalledWith(['/agent-sessions', '/agent-sessions/session-1', '/agents/*'])
    // A session is a conversation, so its restore toast carries the way back into it.
    const config = vi.mocked(toast.success).mock.calls.at(-1)?.[0]
    if (!config || typeof config === 'string' || !config.action) {
      throw new Error('expected the session restore toast to carry the conversation link')
    }
    expect(config.title).toBe('Restored')
    await config.action.onClick()
    expect(mocks.openRoute).toHaveBeenCalledWith('/app/agents', { sessionId: 'session-1' })
  })

  it('shows the owning agent on an archived session row', () => {
    mocks.pagesByPath.set('/archives', [
      {
        items: [{ ...archivedEntry('sessions', 'session-1', 'Session one'), parentName: 'Researcher' }]
      }
    ])

    render(
      <SessionArchiveSection
        retentionDays={30}
        isBatchMode={false}
        isPermanentDeleting={false}
        onRequestDelete={vi.fn()}
      />
    )

    expect(screen.getByText(/from Researcher/)).toBeInTheDocument()
  })

  it.each(dataDomainCases)(
    '$label batch permanent delete uses its direct route, refreshes once, and keeps a stale failure selected',
    async (testCase) => {
      const user = userEvent.setup()
      const firstId = `${testCase.label.toLowerCase()}-1`
      const staleId = `${testCase.label.toLowerCase()}-stale`
      const failedId = `${testCase.label.toLowerCase()}-failed`
      setDomainRecords(testCase, [
        testCase.makeRecord(firstId, `First ${testCase.label}`),
        testCase.makeRecord(staleId, `Stale ${testCase.label}`),
        testCase.makeRecord(failedId, `Failed ${testCase.label}`)
      ])
      mocks.mutate.mockImplementation(async (_method, _path, args) => {
        if (args.params.id === staleId) throw DataApiErrorFactory.notFound(testCase.label, staleId)
        if (args.params.id === failedId) throw new Error('permission denied')
      })
      let pending: PendingPermanentDelete | undefined
      render(
        <testCase.Component
          retentionDays={30}
          isBatchMode
          isPermanentDeleting={false}
          onRequestDelete={(request) => {
            pending = request
          }}
        />
      )
      await user.click(screen.getByRole('checkbox', { name: 'Select all visible items' }))
      await user.click(screen.getByRole('button', { name: 'Delete Permanently 3' }))

      const outcome = await runPendingRequest(pending)

      expect(mocks.mutate.mock.calls).toEqual([
        ['DELETE', testCase.deletePath, { params: { id: firstId }, query: { permanent: true } }],
        ['DELETE', testCase.deletePath, { params: { id: staleId }, query: { permanent: true } }],
        ['DELETE', testCase.deletePath, { params: { id: failedId }, query: { permanent: true } }]
      ])
      expect(outcome).toEqual({
        succeeded: [firstId],
        failed: [
          {
            id: staleId,
            error: 'No longer in the Archive. Refresh and try again.',
            reason: 'no-longer-in-recycle-bin'
          },
          { id: failedId, error: 'permission denied' }
        ]
      })
      expect(mocks.refresh).toHaveBeenCalledTimes(1)
      expect(screen.getByText('2 selected')).toBeInTheDocument()
      expect(screen.getByRole('checkbox', { name: `Select Stale ${testCase.label}` })).toBeChecked()
      expect(screen.getByRole('checkbox', { name: `Select Failed ${testCase.label}` })).toBeChecked()
      expect(toast.warning).toHaveBeenCalledOnce()
      expect(toast.warning).toHaveBeenCalledWith(
        'Permanently deleted: 1; no longer in the Archive: 1; other failures: 1'
      )
      expect(toast.info).not.toHaveBeenCalled()
      expect(toast.error).not.toHaveBeenCalled()
      expect(toast.success).not.toHaveBeenCalled()
    }
  )

  it.each(dataDomainCases)(
    '$label single permanent delete refreshes and keeps a selected stale row for retry',
    async (testCase) => {
      const user = userEvent.setup()
      const staleId = `${testCase.label.toLowerCase()}-stale`
      setDomainRecords(testCase, [testCase.makeRecord(staleId, `Stale ${testCase.label}`)])
      mocks.mutate.mockRejectedValueOnce(DataApiErrorFactory.notFound(testCase.label, staleId))
      let pending: PendingPermanentDelete | undefined
      render(
        <testCase.Component
          retentionDays={30}
          isBatchMode
          isPermanentDeleting={false}
          onRequestDelete={(request) => {
            pending = request
          }}
        />
      )
      await user.click(screen.getByRole('checkbox', { name: `Select Stale ${testCase.label}` }))
      await user.click(screen.getByRole('button', { name: 'Delete Permanently' }))

      const outcome = await runPendingRequest(pending)

      expect(mocks.mutate).toHaveBeenCalledWith('DELETE', testCase.deletePath, {
        params: { id: staleId },
        query: { permanent: true }
      })
      expect(outcome).toEqual({
        succeeded: [],
        failed: [
          {
            id: staleId,
            error: 'No longer in the Archive. Refresh and try again.',
            reason: 'no-longer-in-recycle-bin'
          }
        ]
      })
      expect(mocks.refresh).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('checkbox', { name: `Select Stale ${testCase.label}` })).toBeChecked()
      expect(toast.info).toHaveBeenCalledOnce()
      expect(toast.info).toHaveBeenCalledWith('No longer in the Archive. Refresh and try again.')
      expect(toast.warning).not.toHaveBeenCalled()
      expect(toast.error).not.toHaveBeenCalled()
      expect(toast.success).not.toHaveBeenCalled()
    }
  )

  it('reports an all-stale Topic batch in one user-visible summary', async () => {
    const user = userEvent.setup()
    mocks.pagesByPath.set('/archives', [
      {
        items: [
          archivedEntry('topics', 'topic-stale-1', 'Stale one'),
          archivedEntry('topics', 'topic-stale-2', 'Stale two')
        ]
      }
    ])
    mocks.mutate.mockImplementation(async (_method, _path, args) => {
      throw DataApiErrorFactory.notFound('Topic', args.params.id)
    })
    let pending: PendingPermanentDelete | undefined
    render(
      <TopicArchiveSection
        retentionDays={30}
        isBatchMode
        isPermanentDeleting={false}
        onRequestDelete={(request) => {
          pending = request
        }}
      />
    )
    await user.click(screen.getByRole('checkbox', { name: 'Select all visible items' }))
    await user.click(screen.getByRole('button', { name: 'Delete Permanently 2' }))

    await runPendingRequest(pending)

    expect(screen.getByText('2 selected')).toBeInTheDocument()
    expect(toast.warning).toHaveBeenCalledOnce()
    expect(toast.warning).toHaveBeenCalledWith('Permanently deleted: 0; no longer in the Archive: 2; other failures: 0')
    expect(toast.info).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('sequentially sends exact Agent permanent-delete commands and keeps a false result as stale', async () => {
    const user = userEvent.setup()
    mocks.paginatedItemsByPath.set('/agents', [
      { id: 'agent-1', name: 'First agent', deletedAt: '2026-08-01T00:00:00.000Z' },
      { id: 'agent-2', name: 'Second agent', deletedAt: '2026-08-01T00:00:00.000Z' },
      { id: 'agent-3', name: 'Third agent', deletedAt: '2026-08-01T00:00:00.000Z' }
    ])
    mocks.ipcRequest.mockImplementation(async (_route, input) => {
      if (input.agentId === 'agent-3') throw new Error('agent failed')
      return { deleted: input.agentId === 'agent-1' }
    })
    let pending: PendingPermanentDelete | undefined
    render(
      <AgentArchiveSection
        retentionDays={30}
        isBatchMode
        isPermanentDeleting={false}
        onRequestDelete={(request) => {
          pending = request
        }}
      />
    )
    await user.click(screen.getByRole('checkbox', { name: 'Select all visible items' }))
    await user.click(screen.getByRole('button', { name: 'Delete Permanently 3' }))

    const outcome = await runPendingRequest(pending)

    expect(mocks.ipcRequest.mock.calls).toEqual([
      ['ai.agent.delete', { agentId: 'agent-1', deleteSessions: false, permanent: true }],
      ['ai.agent.delete', { agentId: 'agent-2', deleteSessions: false, permanent: true }],
      ['ai.agent.delete', { agentId: 'agent-3', deleteSessions: false, permanent: true }]
    ])
    expect(outcome).toEqual({
      succeeded: ['agent-1'],
      failed: [
        {
          id: 'agent-2',
          error: 'No longer in the Archive. Refresh and try again.',
          reason: 'no-longer-in-recycle-bin'
        },
        { id: 'agent-3', error: 'agent failed' }
      ]
    })
    expect(mocks.invalidate).toHaveBeenCalledWith(['/agents', '/agent-sessions'])
    expect(mocks.invalidate).toHaveBeenCalledTimes(1)
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Select Second agent' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select Third agent' })).toBeChecked()
    expect(toast.warning).toHaveBeenCalledOnce()
    expect(toast.warning).toHaveBeenCalledWith('Permanently deleted: 1; no longer in the Archive: 1; other failures: 1')
    expect(toast.info).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('sequentially sends exact Session permanent-delete commands and keeps an empty result as stale', async () => {
    const user = userEvent.setup()
    mocks.pagesByPath.set('/archives', [
      {
        items: [
          archivedEntry('sessions', 'session-1', 'First session'),
          archivedEntry('sessions', 'session-2', 'Second session'),
          archivedEntry('sessions', 'session-3', 'Third session')
        ]
      }
    ])
    mocks.ipcRequest.mockImplementation(async (_route, input) => {
      if (input.sessionIds[0] === 'session-3') throw new Error('session failed')
      return { deletedIds: input.sessionIds[0] === 'session-1' ? ['session-1'] : [] }
    })
    let pending: PendingPermanentDelete | undefined
    render(
      <SessionArchiveSection
        retentionDays={30}
        isBatchMode
        isPermanentDeleting={false}
        onRequestDelete={(request) => {
          pending = request
        }}
      />
    )
    await user.click(screen.getByRole('checkbox', { name: 'Select all visible items' }))
    await user.click(screen.getByRole('button', { name: 'Delete Permanently 3' }))

    const outcome = await runPendingRequest(pending)

    expect(mocks.ipcRequest.mock.calls).toEqual([
      ['ai.agent.session.delete', { sessionIds: ['session-1'], permanent: true }],
      ['ai.agent.session.delete', { sessionIds: ['session-2'], permanent: true }],
      ['ai.agent.session.delete', { sessionIds: ['session-3'], permanent: true }]
    ])
    expect(outcome).toEqual({
      succeeded: ['session-1'],
      failed: [
        {
          id: 'session-2',
          error: 'No longer in the Archive. Refresh and try again.',
          reason: 'no-longer-in-recycle-bin'
        },
        { id: 'session-3', error: 'session failed' }
      ]
    })
    expect(mocks.invalidate).toHaveBeenCalledWith(['/agent-sessions', '/agents/*'])
    expect(mocks.invalidate).toHaveBeenCalledTimes(1)
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Select Second session' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select Third session' })).toBeChecked()
    expect(toast.warning).toHaveBeenCalledOnce()
    expect(toast.warning).toHaveBeenCalledWith('Permanently deleted: 1; no longer in the Archive: 1; other failures: 1')
    expect(toast.info).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: 'Agent',
      Component: AgentArchiveSection,
      listPath: '/agents',
      record: { id: 'agent-stale', name: 'Stale agent', deletedAt: '2026-08-01T00:00:00.000Z' },
      request: ['ai.agent.delete', { agentId: 'agent-stale', deleteSessions: false, permanent: true }] as const,
      response: { deleted: false },
      invalidatePaths: ['/agents', '/agent-sessions'],
      checkboxName: 'Select Stale agent'
    },
    {
      label: 'Session',
      Component: SessionArchiveSection,
      listPath: '/archives',
      record: archivedEntry('sessions', 'session-stale', 'Stale session'),
      request: ['ai.agent.session.delete', { sessionIds: ['session-stale'], permanent: true }] as const,
      response: { deletedIds: [] },
      invalidatePaths: ['/agent-sessions', '/agents/*'],
      checkboxName: 'Select Stale session'
    }
  ])('$label single permanent delete reports a resolved negative result as stale', async (testCase) => {
    const user = userEvent.setup()
    if (testCase.listPath === '/agents') mocks.paginatedItemsByPath.set(testCase.listPath, [testCase.record])
    else mocks.pagesByPath.set(testCase.listPath, [{ items: [testCase.record] }])
    mocks.ipcRequest.mockResolvedValueOnce(testCase.response)
    let pending: PendingPermanentDelete | undefined
    render(
      <testCase.Component
        retentionDays={30}
        isBatchMode
        isPermanentDeleting={false}
        onRequestDelete={(request) => {
          pending = request
        }}
      />
    )
    await user.click(screen.getByRole('checkbox', { name: testCase.checkboxName }))
    await user.click(screen.getByRole('button', { name: 'Delete Permanently' }))

    const outcome = await runPendingRequest(pending)

    expect(mocks.ipcRequest).toHaveBeenCalledWith(...testCase.request)
    expect(outcome).toEqual({
      succeeded: [],
      failed: [
        {
          id: testCase.record.id,
          error: 'No longer in the Archive. Refresh and try again.',
          reason: 'no-longer-in-recycle-bin'
        }
      ]
    })
    expect(mocks.invalidate).toHaveBeenCalledOnce()
    expect(mocks.invalidate).toHaveBeenCalledWith(testCase.invalidatePaths)
    expect(screen.getByRole('checkbox', { name: testCase.checkboxName })).toBeChecked()
    expect(toast.info).toHaveBeenCalledOnce()
    expect(toast.info).toHaveBeenCalledWith('No longer in the Archive. Refresh and try again.')
    expect(toast.warning).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('treats restore NOT_FOUND as complete after refresh confirms the Topic is active', async () => {
    const user = userEvent.setup()
    mocks.pagesByPath.set('/archives', [{ items: [archivedEntry('topics', 'topic-1', 'First topic')] }])
    mocks.mutate.mockImplementation(async (method) => {
      if (method === 'POST') throw DataApiErrorFactory.notFound('Topic', 'topic-1')
    })
    vi.mocked(dataApiService.get).mockResolvedValueOnce(deletedTopic('topic-1', 'First topic'))
    render(<TopicArchiveSection retentionDays={30} isBatchMode isPermanentDeleting={false} onRequestDelete={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'Restore' }))

    await waitFor(() => expect(dataApiService.get).toHaveBeenCalledWith('/topics/topic-1'))
    expect(mocks.refresh).toHaveBeenCalled()
    // A concurrent restore that already landed is a success, so the link must work here too.
    const config = vi.mocked(toast.info).mock.calls.at(-1)?.[0]
    if (!config || typeof config === 'string' || !config.action) {
      throw new Error('expected the already-active toast to carry the conversation link')
    }
    expect(config.title).toBe('Restored')
    await config.action.onClick()
    expect(mocks.openRoute).toHaveBeenCalledWith('/app/chat', { topicId: 'topic-1' })
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('offers a way into the conversation it just restored', async () => {
    // Restoring only puts the topic back in the list; the reason to restore is usually to
    // keep reading it, so the toast must reach the chat route for that exact topic. Two rows
    // pin the id to the restored one — a link hard-wired to the first topic would pass with one.
    const user = userEvent.setup()
    mocks.pagesByPath.set('/archives', [
      { items: [archivedEntry('topics', 'topic-1', 'First topic'), archivedEntry('topics', 'topic-2', 'Second topic')] }
    ])
    render(
      <TopicArchiveSection
        retentionDays={30}
        isBatchMode={false}
        isPermanentDeleting={false}
        onRequestDelete={vi.fn()}
      />
    )

    await user.click(screen.getAllByRole('button', { name: 'Restore' })[1])

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Restored', action: expect.objectContaining({ label: 'Go to conversation' }) })
      )
    )

    const config = vi.mocked(toast.success).mock.calls.at(-1)?.[0]
    if (!config || typeof config === 'string' || !config.action) {
      throw new Error('expected a restore toast carrying the conversation link')
    }

    await config.action.onClick()

    expect(mocks.openRoute).toHaveBeenCalledWith('/app/chat', { topicId: 'topic-2' })
  })

  it.each([
    {
      label: 'Painting',
      Component: PaintingArchiveSection,
      seed: () =>
        mocks.pagesByPath.set('/paintings', [
          {
            items: [
              { id: 'painting-1', prompt: 'Mountains', deletedAt: '2026-08-01T00:00:00.000Z', files: { output: [] } }
            ]
          }
        ]),
      mock: () => mocks.ipcRequest.mockResolvedValue(undefined)
    },
    {
      label: 'Assistant',
      Component: AssistantArchiveSection,
      seed: () =>
        mocks.paginatedItemsByPath.set('/assistants', [
          { id: 'assistant-1', name: 'Assistant one', deletedAt: '2026-08-01T00:00:00.000Z' }
        ]),
      mock: () => {}
    },
    {
      label: 'File',
      Component: FileArchiveSection,
      seed: () => mocks.pagesByPath.set('/files/entries', [{ items: [deletedFile('file-1', 'File one')] }]),
      mock: () => mocks.ipcRequest.mockResolvedValue({ succeeded: ['file-1'], failed: [] })
    }
  ] as const)(
    'keeps the $label restore toast plain, with no conversation to jump to',
    async ({ Component, seed, mock }) => {
      const user = userEvent.setup()
      seed()
      mock()

      render(
        <SWRConfig value={{ provider: () => new Map() }}>
          <Component retentionDays={30} isBatchMode={false} isPermanentDeleting={false} onRequestDelete={vi.fn()} />
        </SWRConfig>
      )

      await user.click(screen.getByRole('button', { name: 'Restore' }))

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Restored'))
      expect(mocks.openRoute).not.toHaveBeenCalled()
    }
  )

  it('chunks 501 File permanent deletes and classifies a missing rejected item as stale', async () => {
    const user = userEvent.setup()
    const files = Array.from({ length: 501 }, (_, index) => deletedFile(`file-${index}`, `File ${index}`))
    const ids = files.map((file) => file.id)
    mocks.pagesByPath.set('/files/entries', [{ items: files }])
    mocks.ipcRequest.mockImplementation(async (route, input) => {
      if (route !== 'file.batch_permanent_delete_from_trash') throw new Error(`Unexpected route: ${route}`)
      const chunkIds = input.ids as string[]
      if (chunkIds.length === 1) throw new Error('second chunk unavailable')
      return { succeeded: chunkIds, failed: [] }
    })
    vi.mocked(dataApiService.get).mockRejectedValue(DataApiErrorFactory.notFound('FileEntry', ids[500]))
    let pending: PendingPermanentDelete | undefined
    render(
      <FileArchiveSection
        retentionDays={30}
        isBatchMode
        isPermanentDeleting={false}
        onRequestDelete={(request) => {
          pending = request
        }}
      />
    )
    await user.click(screen.getByRole('checkbox', { name: 'Select all visible items' }))
    await user.click(screen.getByRole('button', { name: 'Delete Permanently 501' }))

    const outcome = await runPendingRequest(pending)

    expect(pending?.fileEntryIds).toEqual(ids)
    const permanentCalls = mocks.ipcRequest.mock.calls.filter(
      ([route]) => route === 'file.batch_permanent_delete_from_trash'
    )
    expect(permanentCalls).toEqual([
      ['file.batch_permanent_delete_from_trash', { ids: ids.slice(0, 500) }],
      ['file.batch_permanent_delete_from_trash', { ids: ids.slice(500) }]
    ])
    expect(outcome).toEqual({
      succeeded: ids.slice(0, 500),
      failed: [
        {
          id: ids[500],
          error: 'No longer in the Archive. Refresh and try again.',
          reason: 'no-longer-in-recycle-bin'
        }
      ]
    })
    expect(mocks.invalidate).toHaveBeenCalledOnce()
    expect(mocks.invalidate).toHaveBeenCalledWith(['/files/entries'])
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Select File 500.md' })).toBeChecked()
    expect(toast.warning).toHaveBeenCalledOnce()
    expect(toast.warning).toHaveBeenCalledWith(
      'Permanently deleted: 500; no longer in the Archive: 1; other failures: 0'
    )
    expect(toast.info).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('reports a single missing File permanent-delete failure as no longer in the Archive', async () => {
    const user = userEvent.setup()
    const file = deletedFile('file-missing', 'Missing')
    mocks.pagesByPath.set('/files/entries', [{ items: [file] }])
    mocks.ipcRequest.mockResolvedValueOnce({
      succeeded: [],
      failed: [{ id: file.id, error: 'not found' }]
    })
    vi.mocked(dataApiService.get).mockRejectedValueOnce(DataApiErrorFactory.notFound('FileEntry', file.id))
    let pending: PendingPermanentDelete | undefined
    render(
      <FileArchiveSection
        retentionDays={30}
        isBatchMode
        isPermanentDeleting={false}
        onRequestDelete={(request) => {
          pending = request
        }}
      />
    )
    await user.click(screen.getByRole('checkbox', { name: 'Select Missing.md' }))
    await user.click(screen.getByRole('button', { name: 'Delete Permanently' }))

    const outcome = await runPendingRequest(pending)

    expect(outcome).toEqual({
      succeeded: [],
      failed: [
        {
          id: file.id,
          error: 'No longer in the Archive. Refresh and try again.',
          reason: 'no-longer-in-recycle-bin'
        }
      ]
    })
    expect(mocks.invalidate).toHaveBeenCalledWith(['/files/entries'])
    expect(mocks.invalidate.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(dataApiService.get).mock.invocationCallOrder[0]
    )
    expect(toast.info).toHaveBeenCalledOnce()
    expect(toast.info).toHaveBeenCalledWith('No longer in the Archive. Refresh and try again.')
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('chunks 501 File restores and counts a failed final item as complete only when it is active', async () => {
    const user = userEvent.setup()
    const files = Array.from({ length: 501 }, (_, index) => deletedFile(`file-${index}`, `File ${index}`))
    const ids = files.map((file) => file.id)
    mocks.pagesByPath.set('/files/entries', [{ items: files }])
    mocks.ipcRequest.mockImplementation(async (route, input) => {
      if (route !== 'file.batch_restore') throw new Error(`Unexpected route: ${route}`)
      const chunkIds = input.ids as string[]
      return chunkIds.length === 1
        ? { succeeded: [], failed: [{ id: chunkIds[0], error: 'not found' }] }
        : { succeeded: chunkIds, failed: [] }
    })
    vi.mocked(dataApiService.get).mockResolvedValue({ ...files[500], deletedAt: undefined })
    render(<FileArchiveSection retentionDays={30} isBatchMode isPermanentDeleting={false} onRequestDelete={vi.fn()} />)
    await user.click(screen.getByRole('checkbox', { name: 'Select all visible items' }))

    await user.click(screen.getByRole('button', { name: 'Restore 501' }))

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Restored 501 items'))
    const restoreCalls = mocks.ipcRequest.mock.calls.filter(([route]) => route === 'file.batch_restore')
    expect(restoreCalls).toEqual([
      ['file.batch_restore', { ids: ids.slice(0, 500) }],
      ['file.batch_restore', { ids: ids.slice(500) }]
    ])
    expect(screen.queryByText(/selected$/)).not.toBeInTheDocument()
    expect(mocks.invalidate).toHaveBeenCalledOnce()
    expect(dataApiService.get).toHaveBeenCalledWith(`/files/entries/${ids[500]}`)
    expect(toast.success).toHaveBeenCalledOnce()
    expect(toast.info).not.toHaveBeenCalled()
    expect(toast.warning).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('keeps a missing File restore as a real failure after refreshing the trash list', async () => {
    const user = userEvent.setup()
    const file = deletedFile('file-missing', 'Missing')
    mocks.pagesByPath.set('/files/entries', [{ items: [file] }])
    mocks.ipcRequest.mockResolvedValueOnce({
      succeeded: [],
      failed: [{ id: file.id, error: 'not found' }]
    })
    vi.mocked(dataApiService.get).mockRejectedValueOnce(DataApiErrorFactory.notFound('FileEntry', file.id))
    render(<FileArchiveSection retentionDays={30} isBatchMode isPermanentDeleting={false} onRequestDelete={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'Restore' }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to restore'))
    expect(mocks.invalidate).toHaveBeenCalledWith(['/files/entries', '/files/entries/*'])
    expect(mocks.invalidate.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(dataApiService.get).mock.invocationCallOrder[0]
    )
    expect(toast.info).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('classifies only an active File permanent-delete failure as stale after invalidation', async () => {
    const user = userEvent.setup()
    const active = deletedFile('file-active', 'Active')
    const referenced = deletedFile('file-referenced', 'Referenced')
    mocks.pagesByPath.set('/files/entries', [{ items: [active, referenced] }])
    mocks.ipcRequest.mockResolvedValueOnce({
      succeeded: [],
      failed: [
        { id: active.id, error: 'not in trash' },
        { id: referenced.id, error: 'still referenced' }
      ]
    })
    vi.mocked(dataApiService.get).mockImplementation((path) =>
      path === `/files/entries/${active.id}`
        ? Promise.resolve({ ...active, deletedAt: undefined } as never)
        : Promise.resolve(referenced as never)
    )
    let pending: PendingPermanentDelete | undefined
    render(
      <FileArchiveSection
        retentionDays={30}
        isBatchMode
        isPermanentDeleting={false}
        onRequestDelete={(request) => {
          pending = request
        }}
      />
    )
    await user.click(screen.getByRole('checkbox', { name: 'Select all visible items' }))
    await user.click(screen.getByRole('button', { name: 'Delete Permanently 2' }))

    const outcome = await runPendingRequest(pending)

    expect(outcome).toEqual({
      succeeded: [],
      failed: [
        {
          id: active.id,
          error: 'No longer in the Archive. Refresh and try again.',
          reason: 'no-longer-in-recycle-bin'
        },
        { id: referenced.id, error: 'still referenced' }
      ]
    })
    expect(mocks.invalidate.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(dataApiService.get).mock.invocationCallOrder[0]
    )
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    expect(toast.warning).toHaveBeenCalledOnce()
    expect(toast.warning).toHaveBeenCalledWith('Permanently deleted: 0; no longer in the Archive: 1; other failures: 1')
    expect(toast.info).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })
})

const { default: AllArchiveSection } = await import('../AllArchiveSection')

describe('All archive actions', () => {
  it.each([false, true])('detaches referenced files through the real All section (batch=%s)', async (isBatchMode) => {
    mocks.pagesByPath.set('/archives', [
      {
        items: [
          { id: 'files:referenced', entityId: 'referenced', domain: 'files', name: 'Referenced file', deletedAt: 100 }
        ]
      }
    ])
    mocks.ipcRequest.mockImplementation(async (route, payload) => {
      if (route === 'file.batch_permanent_delete_from_trash' && payload.detachReferences) {
        return { succeeded: ['referenced'], failed: [] }
      }
      return { succeeded: [], failed: [{ id: 'referenced', error: 'File is still referenced' }] }
    })
    const user = userEvent.setup()
    let pending: PendingPermanentDelete | undefined
    render(
      <AllArchiveSection
        retentionDays={30}
        isBatchMode={isBatchMode}
        isPermanentDeleting={false}
        onRequestDelete={(request) => {
          pending = request
        }}
      />
    )
    if (isBatchMode) {
      await user.click(screen.getByRole('checkbox', { name: 'Select all visible items' }))
      await user.click(screen.getByRole('button', { name: 'Delete Permanently 1' }))
    } else {
      await user.click(screen.getByRole('button', { name: 'Delete Permanently' }))
    }
    expect(pending?.fileEntryIds).toEqual(['referenced'])
    expect(mocks.ipcRequest).not.toHaveBeenCalled()
    if (!pending) throw new Error('expected deletion confirmation')
    let outcome
    await act(async () => {
      outcome = await pending!.run(pending!.items, { detachReferences: true })
    })
    expect(outcome).toEqual({ succeeded: ['files:referenced'], failed: [] })
    expect(mocks.ipcRequest).toHaveBeenCalledWith('file.batch_permanent_delete_from_trash', {
      ids: ['referenced'],
      detachReferences: true
    })
  })

  function seedMixedArchive() {
    mocks.pagesByPath.set('/archives', [
      {
        items: [
          { id: 'topics:same', entityId: 'same', domain: 'topics', name: 'Archived topic', deletedAt: 200 },
          { id: 'files:same', entityId: 'same', domain: 'files', name: 'Archived file', deletedAt: 100 }
        ]
      }
    ])
  }

  it('routes a mixed restore by domain and retains only failed selections even when entity IDs match', async () => {
    seedMixedArchive()
    const user = userEvent.setup()
    mocks.ipcRequest.mockResolvedValue({ succeeded: [], failed: [{ id: 'same', error: 'File unavailable' }] })
    vi.mocked(dataApiService.get).mockResolvedValue({ origin: 'internal', deletedAt: 100 })
    render(<AllArchiveSection retentionDays={30} isBatchMode isPermanentDeleting={false} onRequestDelete={vi.fn()} />)
    await user.click(screen.getByRole('checkbox', { name: 'Select all visible items' }))
    await user.click(screen.getByRole('button', { name: 'Restore 2' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Restore 1' })).toBeEnabled())
    expect(screen.getByRole('checkbox', { name: 'Select Archived topic' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select Archived file' })).toBeChecked()
    expect(mocks.mutate).toHaveBeenCalledWith('POST', '/topics/:id/restore', { params: { id: 'same' } })
    expect(mocks.ipcRequest).toHaveBeenCalledWith('file.batch_restore', { ids: ['same'] })
    expect(toast.warning).toHaveBeenCalledWith('Restored 1 item; 1 failed')
  })

  it('offers a way into a conversation restored from the mixed All tab', async () => {
    // All is the default tab, so this is the path most restores actually take — it reaches
    // the topic action through the per-domain map rather than TopicArchiveSection directly.
    mocks.pagesByPath.set('/archives', [
      {
        items: [
          { id: 'topics:t1', entityId: 't1', domain: 'topics', name: 'Archived topic', deletedAt: 200 },
          { id: 'files:f1', entityId: 'f1', domain: 'files', name: 'Archived file', deletedAt: 100 }
        ]
      }
    ])
    const user = userEvent.setup()
    render(
      <AllArchiveSection retentionDays={30} isBatchMode={false} isPermanentDeleting={false} onRequestDelete={vi.fn()} />
    )

    await user.click(screen.getAllByRole('button', { name: 'Restore' })[0])

    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const config = vi.mocked(toast.success).mock.calls.at(-1)?.[0]
    if (!config || typeof config === 'string' || !config.action) {
      throw new Error('expected the topic restore toast to carry the conversation link')
    }
    expect(config.title).toBe('Restored')
    await config.action.onClick()
    expect(mocks.openRoute).toHaveBeenCalledWith('/app/chat', { topicId: 't1' })
  })

  it('offers a way back into a Session restored from the mixed All tab', async () => {
    mocks.pagesByPath.set('/archives', [
      {
        items: [
          { id: 'topics:t1', entityId: 't1', domain: 'topics', name: 'Archived topic', deletedAt: 200 },
          { id: 'sessions:s1', entityId: 's1', domain: 'sessions', name: 'Archived session', deletedAt: 200 }
        ]
      }
    ])
    mocks.ipcRequest.mockResolvedValue({ id: 's1' })
    const user = userEvent.setup()
    render(
      <AllArchiveSection retentionDays={30} isBatchMode={false} isPermanentDeleting={false} onRequestDelete={vi.fn()} />
    )

    await user.click(screen.getAllByRole('button', { name: 'Restore' })[1])

    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const config = vi.mocked(toast.success).mock.calls.at(-1)?.[0]
    if (!config || typeof config === 'string' || !config.action) {
      throw new Error('expected the session restore toast to carry the conversation link')
    }
    await config.action.onClick()
    expect(mocks.openRoute).toHaveBeenCalledWith('/app/agents', { sessionId: 's1' })
  })

  it('keeps the File row in the All tab free of a conversation link', async () => {
    mocks.pagesByPath.set('/archives', [
      {
        items: [
          { id: 'topics:t1', entityId: 't1', domain: 'topics', name: 'Archived topic', deletedAt: 200 },
          { id: 'files:f1', entityId: 'f1', domain: 'files', name: 'Archived file', deletedAt: 100 }
        ]
      }
    ])
    mocks.ipcRequest.mockResolvedValue({ succeeded: ['f1'], failed: [] })
    const user = userEvent.setup()
    render(
      <AllArchiveSection retentionDays={30} isBatchMode={false} isPermanentDeleting={false} onRequestDelete={vi.fn()} />
    )

    await user.click(screen.getAllByRole('button', { name: 'Restore' })[1])

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Restored'))
    expect(mocks.openRoute).not.toHaveBeenCalled()
  })

  it('refreshes once per external notification batch and stops listening after unmount', async () => {
    const { unmount } = render(
      <AllArchiveSection retentionDays={30} isBatchMode={false} isPermanentDeleting={false} onRequestDelete={vi.fn()} />
    )
    await act(async () => {})
    mocks.refresh.mockClear()
    const changes = [
      { endpoint: '/topics', kind: 'membership' },
      { endpoint: '/assistants', kind: 'membership' }
    ] as const
    await act(async () => MockDataApiUtils.emitDataChange([...changes]))
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
    unmount()
    MockDataApiUtils.emitDataChange([...changes])
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
  })

  it('coalesces mutation refreshes and notifications through a failed batch, then resumes external updates', async () => {
    seedMixedArchive()
    vi.mocked(dataApiService.get).mockResolvedValue(deletedFile('same', 'Archived file'))
    const user = userEvent.setup()
    let pending: PendingPermanentDelete | undefined
    mocks.mutate.mockImplementation(async () => {
      MockDataApiUtils.emitDataChange([
        { endpoint: '/topics', kind: 'membership' },
        { endpoint: '/assistants', kind: 'membership' }
      ])
      expect(mocks.refresh).not.toHaveBeenCalled()
    })
    mocks.ipcRequest.mockImplementation(async () => {
      MockDataApiUtils.emitDataChange([{ endpoint: '/files/entries', kind: 'membership' }])
      expect(mocks.refresh).not.toHaveBeenCalled()
      throw new Error('File unavailable')
    })
    render(
      <AllArchiveSection
        retentionDays={30}
        isBatchMode
        isPermanentDeleting={false}
        onRequestDelete={(request) => {
          pending = request
        }}
      />
    )
    await act(async () => {})
    mocks.refresh.mockClear()
    await user.click(screen.getByRole('checkbox', { name: 'Select all visible items' }))
    await user.click(screen.getByRole('button', { name: 'Delete Permanently 2' }))
    expect(await runPendingRequest(pending)).toEqual({
      succeeded: ['topics:same'],
      failed: [{ id: 'files:same', error: 'File unavailable' }]
    })
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('checkbox', { name: 'Select Archived topic' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select Archived file' })).toBeChecked()
    await act(async () => MockDataApiUtils.emitDataChange([{ endpoint: '/files/entries', kind: 'membership' }]))
    expect(mocks.refresh).toHaveBeenCalledTimes(2)
  })

  it('passes only raw file IDs to the reference check before a mixed permanent delete', async () => {
    seedMixedArchive()
    const user = userEvent.setup()
    let pending: PendingPermanentDelete | undefined
    mocks.ipcRequest.mockResolvedValue({ succeeded: ['same'], failed: [] })
    render(
      <AllArchiveSection
        retentionDays={30}
        isBatchMode
        isPermanentDeleting={false}
        onRequestDelete={(request) => {
          pending = request
        }}
      />
    )
    await user.click(screen.getByRole('checkbox', { name: 'Select all visible items' }))
    await user.click(screen.getByRole('button', { name: 'Delete Permanently 2' }))
    expect(pending?.fileEntryIds).toEqual(['same'])
    expect(mocks.mutate).not.toHaveBeenCalled()
    expect(mocks.ipcRequest).not.toHaveBeenCalled()
    expect(await runPendingRequest(pending)).toEqual({ succeeded: ['topics:same', 'files:same'], failed: [] })
    expect(mocks.mutate).toHaveBeenCalledWith('DELETE', '/topics/:id', {
      params: { id: 'same' },
      query: { permanent: true }
    })
    expect(mocks.ipcRequest).toHaveBeenCalledWith('file.batch_permanent_delete_from_trash', { ids: ['same'] })
  })
})
