// Destination selection uses the real TreeSelect, which is absent from the global stand-in.
vi.mock('@cherrystudio/ui', async (importOriginal) => await importOriginal())

const { ipcRequest } = vi.hoisted(() => ({ ipcRequest: vi.fn() }))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: ipcRequest, on: vi.fn(() => () => {}) }
}))

import { mockLocalTime } from '@test-helpers/renderer/localTime'
import { mockUsePreference } from '@test-mocks/renderer/usePreference'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import matter from 'gray-matter'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ObsidianProcessingMethod, PopupContainer } from '@renderer/components/ObsidianExportDialog'
import i18n from '@renderer/i18n/resolver'
import * as exportService from '@renderer/services/ExportService'

const body = '# Body\n\nHello from the chat.'

beforeEach(() => {
  vi.clearAllMocks()
  HTMLElement.prototype.scrollIntoView ??= vi.fn()
  mockUsePreference.mockReturnValue(['', vi.fn()])
  ipcRequest.mockImplementation(async (route: string) => {
    if (route === 'export.obsidian.get_vaults') return [{ id: 'notes-id', name: 'Notes', path: '/vaults/Notes' }]
    if (route === 'export.obsidian.get_files')
      return [
        { path: 'Projects', name: 'Projects', type: 'folder' },
        { path: 'Archive.md', name: 'Archive.md', type: 'folder' },
        { path: 'Archive.md/Log.md', name: 'Log.md', type: 'markdown' }
      ]
    return undefined
  })
  vi.spyOn(window, 'open').mockReturnValue(null)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

type WriteMode = React.ComponentProps<typeof PopupContainer>['processingMethod']

const chooseOption = async (current: string, next: string) => {
  const label = await screen.findByText(current, { selector: '[role="combobox"] span' })
  fireEvent.keyDown(label, { key: 'Enter' })
  fireEvent.keyDown(await screen.findByRole('option', { name: next }), { key: 'Enter' })
}

const openExport = async (title: string, tags: string, processingMethod: WriteMode) => {
  const user = userEvent.setup()
  render(
    <PopupContainer
      title={title}
      obsidianTags={tags}
      processingMethod={processingMethod}
      open
      resolve={vi.fn()}
      rawContent={body}
    />
  )

  const confirm = await screen.findByRole('button', { name: i18n.t('chat.topics.export.obsidian_btn') })
  await waitFor(() => expect(confirm).toBeEnabled())
  const root = i18n.t('chat.topics.export.obsidian_root_directory')
  let selected = root
  const select = async (selection: string) => {
    const next = selection || root
    await user.click(await screen.findByText(selected, { selector: '[role="combobox"] span' }))
    await user.type(screen.getByPlaceholderText(i18n.t('common.search')), next)
    await user.click(screen.getByRole('treeitem', { name: (name) => name.includes(next) }))
    selected = next
  }
  const submit = async () => {
    await user.click(confirm)
    await waitFor(() => expect(window.open).toHaveBeenCalled())
    return new URL(String(vi.mocked(window.open).mock.calls[0][0])).searchParams
  }
  return { user, select, submit, confirm }
}

const exportNewNote = async (title: string, tags: string) => {
  const { submit } = await openExport(title, tags, ObsidianProcessingMethod.NEW_OR_OVERWRITE)
  await submit()
  return matter(await navigator.clipboard.readText())
}

describe('Obsidian export destination', () => {
  it.each(['markdown', 'clipboard'])('stops a cancelled export while waiting for %s', async (stage) => {
    const user = userEvent.setup()
    const pending = Promise.withResolvers<void>()
    const resolve = vi.fn()
    const markdown = vi.spyOn(exportService, 'messageToMarkdown').mockImplementation(async () => {
      if (stage === 'markdown') await pending.promise
      return body
    })
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockReturnValue(pending.promise)
    render(
      <PopupContainer
        title="Meeting"
        obsidianTags=""
        processingMethod={ObsidianProcessingMethod.NEW_OR_OVERWRITE}
        open
        resolve={resolve}
        message={{
          id: 'm',
          topicId: 'topic',
          createdAt: '2026-01-01',
          role: 'user',
          status: 'success',
          parts: [{ type: 'text', text: body }]
        }}
      />
    )

    const confirm = await screen.findByRole('button', { name: i18n.t('chat.topics.export.obsidian_btn') })
    await waitFor(() => expect(confirm).toBeEnabled())
    await user.click(confirm)
    await waitFor(() => expect(stage === 'markdown' ? markdown : write).toHaveBeenCalled())
    if (stage === 'markdown') await user.click(screen.getByRole('button', { name: i18n.t('common.cancel') }))
    else await user.keyboard('{Escape}')
    expect(resolve).toHaveBeenCalledWith(false)
    await act(async () => pending.resolve())

    if (stage === 'markdown') expect(write).not.toHaveBeenCalled()
    expect(window.open).not.toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalledWith(true)
  })

  it.each([
    { selections: ['Archive.md'], path: 'Archive.md/Meeting.md', mode: 'overwrite' },
    { selections: ['Log.md'], path: 'Archive.md/Log.md', mode: 'append' },
    { selections: ['Log.md', ''], path: 'Meeting.md', mode: 'overwrite' },
    {
      selections: ['Projects'],
      initialMode: ObsidianProcessingMethod.APPEND,
      path: 'Projects/Meeting.md',
      mode: 'append'
    },
    { selections: ['Archive.md', ''], initialMode: ObsidianProcessingMethod.APPEND, path: 'Meeting.md', mode: 'append' }
  ])('opens $path with $mode', async ({ selections, initialMode, path, mode }) => {
    const { select, submit } = await openExport('Meeting', '', initialMode ?? ObsidianProcessingMethod.NEW_OR_OVERWRITE)
    for (const selection of selections) await select(selection)
    const params = await submit()
    expect(params.get('file')).toBe(path)
    expect(params.get(mode)).toBe('true')
  })

  it('restores a custom title and prepend mode after visiting an existing note', async () => {
    const { user, select, submit } = await openExport('Meeting', '', ObsidianProcessingMethod.APPEND)
    const title = screen.getByPlaceholderText(i18n.t('chat.topics.export.obsidian_title_placeholder'))
    await user.clear(title)
    await user.type(title, 'Custom')
    await chooseOption(
      i18n.t('chat.topics.export.obsidian_operate_append'),
      i18n.t('chat.topics.export.obsidian_operate_prepend')
    )
    await select('Log.md')
    await select('Projects')
    const params = await submit()
    expect([params.get('file'), params.get('prepend')]).toEqual(['Projects/Custom.md', 'true'])
  })

  it('uses a listed vault when the saved default no longer exists', async () => {
    mockUsePreference.mockReturnValue(['Renamed vault', vi.fn()])
    const { submit } = await openExport('Meeting', '', ObsidianProcessingMethod.APPEND)
    const params = await submit()
    expect(params.get('vault')).toBe('notes-id')
  })

  it('lists and exports to the selected vault when two vaults are named Notes', async () => {
    ipcRequest.mockImplementation(async (route, input) => {
      if (route === 'export.obsidian.get_vaults') {
        return [
          { id: 'personal-id', name: 'Notes', path: '/Personal/Notes' },
          { id: 'work-id', name: 'Notes', path: '/Work/Notes' }
        ]
      }
      return input.vaultId === 'work-id' ? [{ name: 'Sprint.md', path: 'Sprint.md', type: 'markdown' }] : []
    })
    const { select, submit } = await openExport('Meeting', '', ObsidianProcessingMethod.APPEND)
    await chooseOption('/Personal/Notes', '/Work/Notes')
    await select('Sprint.md')
    const params = await submit()
    expect([params.get('vault'), params.get('file')]).toEqual(['work-id', 'Sprint.md'])
  })

  it('keeps a title typed on an existing note when moving to the root', async () => {
    const { user, select, submit } = await openExport('Meeting', '', ObsidianProcessingMethod.NEW_OR_OVERWRITE)
    await select('Log.md')
    const title = screen.getByDisplayValue('Log')
    await user.clear(title)
    await user.type(title, 'Retrospective')
    await select('')
    const params = await submit()
    expect([params.get('file'), params.get('overwrite')]).toEqual(['Retrospective.md', 'true'])
  })

  it('keeps the active vault tree when a previous scan finishes late', async () => {
    const slowScan = Promise.withResolvers<{ name: string; path: string; type: 'folder' }[]>()
    ipcRequest.mockImplementation(async (route: string, input?: { vaultId: string }) => {
      if (route === 'export.obsidian.get_vaults')
        return ['Notes', 'Work', 'Personal'].map((name) => ({ id: name + '-id', name, path: '/vaults/' + name }))
      if (input?.vaultId === 'Work-id') return slowScan.promise
      if (input?.vaultId === 'Personal-id') return [{ path: 'Journal', name: 'Journal', type: 'folder' }]
      return []
    })
    const { select, submit, confirm } = await openExport('Meeting', '', ObsidianProcessingMethod.APPEND)
    await chooseOption('Notes', 'Work')
    expect(confirm).toBeDisabled()
    await chooseOption('Work', 'Personal')
    await waitFor(() => expect(confirm).toBeEnabled())
    await act(async () => slowScan.resolve([]))
    await select('Journal')
    const params = await submit()
    expect([params.get('vault'), params.get('file'), params.get('append')]).toEqual([
      'Personal-id',
      'Journal/Meeting.md',
      'true'
    ])
  })
})

describe('ObsidianExportDialog front matter', () => {
  it.each([
    { place: 'Shanghai', offsetHours: 8, now: '2027-01-01T23:30:00Z', today: '2027-01-02' },
    { place: 'Los Angeles', offsetHours: -8, now: '2027-01-02T01:30:00Z', today: '2027-01-01' }
  ])('exports the local calendar day as the created date in $place', async ({ offsetHours, now, today }) => {
    mockLocalTime(now, offsetHours)
    const note = await exportNewNote('Meeting', '')

    expect(note.matter).toContain(`created: ${today}\n`)
  })

  it('keeps a ": " title and turns comma-separated "#" tags into a plain tag list', async () => {
    const note = await exportNewNote('Meeting: sprint planning', '#work, notes')

    expect(note.data.title).toBe('Meeting: sprint planning')
    expect(note.data.tags).toEqual(['work', 'notes'])
    expect(note.content.trim()).toBe(body)
  })

  it('keeps a title starting with "#" instead of turning it into a YAML comment', async () => {
    const note = await exportNewNote('# Draft', '')

    expect(note.data.title).toBe('# Draft')
  })

  it.each(['["work", "notes"]', "['work', 'notes']", '[ "work", "notes" ]'])(
    'parses the quoted tag list %s without keeping the quotes',
    async (input) => {
      const note = await exportNewNote('Weekly sync', input)

      expect(note.data.tags).toEqual(['work', 'notes'])
    }
  )

  it('turns a bare bracketed list like [work, notes] into two clean tags', async () => {
    const note = await exportNewNote('Weekly sync', '[work, notes]')

    expect(note.data.tags).toEqual(['work', 'notes'])
  })

  it('keeps an empty list from becoming a literal tag', async () => {
    const note = await exportNewNote('Weekly sync', '[]')

    expect(note.data.tags).toEqual([])
  })

  it('falls back to comma splitting when a hash makes the list invalid YAML', async () => {
    const note = await exportNewNote('Weekly sync', '[work, #notes]')

    expect(note.data.tags).toEqual(['work', 'notes'])
  })

  it('keeps a long title on a single front matter line', async () => {
    const longTitle =
      'Meeting: sprint planning retrospective for the payments team covering incident review and roadmap alignment'
    const note = await exportNewNote(longTitle, '')

    expect(note.data.title).toBe(longTitle)
    expect(note.matter.split('\n').some((line) => line.includes(longTitle))).toBe(true)
  })
})
