import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { QuickPanelProvider } from '@renderer/components/QuickPanel'
import enUs from '@renderer/i18n/locales/en-us.json'
import { voiceTargetManager } from '@renderer/services/voice'
import type { FileMetadata } from '@renderer/types/file'
import { MAX_COORDINATOR_ACTIVITY_LENGTH } from '@shared/data/api/schemas/personalAssistant'
import { FILE_TYPE } from '@shared/types/file'

import PersonalAssistantComposer from '../PersonalAssistantComposer'

vi.unmock('@cherrystudio/ui')

const context = {
  sessionId: 'coordinator',
  canLinkWorkspaceFile: true,
  agentId: 'agent',
  entries: [],
  modelId: 'p::chat',
  onSelect: async () => {}
} as const
const inputLabel = enUs['personal_assistant.input.placeholder']
const template = '/tmp/template/report.txt'
const unrelated = '/tmp/unrelated/report.txt'
const discard = '/tmp/discard.txt'
const pastedText = '/tmp/pasted_text.txt'
const templateId = 'f0000000-0000-4000-8000-000000000001'
const unrelatedId = 'f0000000-0000-4000-8000-000000000002'
const discardId = 'f0000000-0000-4000-8000-000000000003'
const pastedTextId = 'f0000000-0000-4000-8000-000000000004'
const originalApi = window.api

const pathsToIds = new Map([
  [template, templateId],
  [unrelated, unrelatedId],
  [discard, discardId],
  [pastedText, pastedTextId]
])

function metadata(path: string): FileMetadata {
  const name = path.split('/').at(-1)!
  return {
    id: path,
    path,
    name,
    origin_name: name,
    ext: '.txt',
    count: 1,
    size: 12,
    type: FILE_TYPE.TEXT,
    created_at: '2026-12-17T00:00:00.000Z'
  }
}

function installFileBridge(
  pickedPaths = [template, unrelated],
  pickWorkspaceFile?: () => Promise<{ id: string; filename: string } | null>
) {
  const select = vi.fn(async () => pickedPaths.map(metadata))
  const request = vi.fn(
    async (route: string, input: { path?: string; id?: string; purpose?: string; workspaceId?: string }) => {
      switch (route) {
        case 'skill.reconcile':
          return { ok: true, data: undefined }
        case 'ai.personal_assistant.workspace_file.select':
          return { ok: true, data: await pickWorkspaceFile?.() }
        case 'file.create_internal_entry':
          return { ok: true, data: { id: pathsToIds.get(input.path!) } }
        case 'file.get_physical_path':
          return { ok: true, data: `/tmp/cherry-storage/${input.id}.txt` }
        case 'file.get_metadata':
          return { ok: true, data: { kind: 'file', mime: 'text/plain', type: FILE_TYPE.TEXT, createdAt: 0, size: 12 } }
        default:
          throw new Error(`Unexpected route ${route}`)
      }
    }
  )
  const write = vi.fn(async () => undefined)
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: {
      ...window.api,
      file: {
        ...window.api.file,
        select,
        listDirectoryEntries: async () => [
          { path: '/tmp/template/archive', isDirectory: true },
          { path: template, isDirectory: false }
        ],
        getPathForFile: () => discard,
        createTempFile: async () => pastedText,
        write
      },
      ipcApi: { ...window.api.ipcApi, request }
    }
  })
  return { request, write, select }
}

async function getRichInput(user: ReturnType<typeof userEvent.setup>) {
  const fallback = screen.queryByRole('textbox')
  if (fallback instanceof HTMLTextAreaElement) await user.click(fallback)
  await act(() => vi.dynamicImportSettled())
  await waitFor(() =>
    expect(screen.getByRole('textbox', { name: inputLabel })).toHaveAttribute('contenteditable', 'true')
  )
  return screen.getByRole('textbox', { name: inputLabel })
}

async function linkFromMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Input Quick Panel' }))
  await user.click(await screen.findByRole('button', { name: 'Link workspace file' }))
}

const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
const rangeBounds = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect')

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  // Give the real QuickPanel virtual list a viewport in jsdom.
  const getRect = HTMLElement.prototype.getBoundingClientRect
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('dynamic-virtual-list') ? new DOMRect(0, 0, 600, 300) : getRect.call(this)
  })
  MockCacheUtils.resetMocks()
  const refetch = vi.fn()
  const mutate = vi.fn()
  mockUseQuery.mockImplementation((path) => ({
    data: path === '/models/p::chat' ? { id: 'p::chat', name: 'Chat', providerId: 'p', capabilities: [] } : undefined,
    isLoading: false,
    isRefreshing: false,
    refetch,
    mutate
  }))
  MockUsePreferenceUtils.resetMocks()
  MockUsePreferenceUtils.setPreferenceValue('agent.input.toolbar.pinned_tools', [
    'attachment',
    'skills',
    'permission-mode'
  ])
  MockUsePreferenceUtils.setPreferenceValue('chat.message.font_size', 14)
  MockUsePreferenceUtils.setPreferenceValue('chat.input.send_message_shortcut', ['Enter'])
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => new DOMRect() }
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  window.api = originalApi
  for (const [key, descriptor] of [
    ['getClientRects', rangeRects],
    ['getBoundingClientRect', rangeBounds]
  ] as const) {
    if (descriptor) Object.defineProperty(Range.prototype, key, descriptor)
    else Reflect.deleteProperty(Range.prototype, key)
  }
})

describe('PersonalAssistantComposer', () => {
  it('uses the shared model effort for an input without touching ordinary session history or cost', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('feature.personal_assistant.reasoning_effort', 'high')
    const model = {
      id: 'p::chat',
      name: 'Chat',
      providerId: 'p',
      capabilities: [],
      reasoning: { controls: [{ kind: 'effort', values: ['low', 'high'] }], selectableEfforts: ['low', 'high'] }
    }
    const query = mockUseQuery.getMockImplementation()!
    mockUseQuery.mockImplementation((path, options) => {
      const normal = query(path, options)
      return path === '/models/p::chat' ? { ...normal, data: model } : normal
    })
    const onSubmit = vi.fn().mockResolvedValue(true)
    render(<PersonalAssistantComposer {...context} onSubmit={onSubmit} />, { wrapper: QuickPanelProvider })
    const input = await getRichInput(user)
    expect(screen.getByRole('button', { name: enUs['agent.speed.title'] })).toBeVisible()
    act(() => input.focus())
    await user.paste('Compare estimates')
    await user.keyboard('{Enter}')
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith([{ type: 'text', text: 'Compare estimates' }], { reasoningEffort: 'high' })
    )
    expect(
      mockUseQuery.mock.calls.some(
        ([path, options]) => path === '/agent-sessions/:sessionId/cost' && options?.enabled !== false
      )
    ).toBe(false)
  })

  it('isolates unsent text, uploads and recalled user inputs by coordinator session', async () => {
    const user = userEvent.setup()
    installFileBridge([template])
    const onSubmit = vi.fn().mockResolvedValue(true)
    const composer = (sessionId: string) => (
      <PersonalAssistantComposer
        {...context}
        sessionId={sessionId}
        entries={[
          { id: '1', kind: 'input', text: 'Earlier ' + sessionId, createdAt: 1, attachments: [] },
          { id: '2', kind: 'answer', text: 'Private reply', createdAt: 2, attachments: [] }
        ]}
        onSubmit={onSubmit}
      />
    )
    const view = render(composer('alpha'), { wrapper: QuickPanelProvider })
    const first = await getRichInput(user)
    act(() => first.focus())
    await user.paste('Pending alpha')
    await user.click(screen.getByRole('button', { name: 'Upload attachment' }))
    await screen.findByText('report.txt')

    view.rerender(composer('beta'))
    const second = await getRichInput(user)
    expect(second).not.toHaveTextContent('Pending alpha')
    expect(screen.queryByText('report.txt')).not.toBeInTheDocument()
    act(() => second.focus())
    await user.keyboard('{ArrowUp}')
    expect(second).toHaveTextContent('Earlier beta')

    view.rerender(composer('alpha'))
    const restored = await getRichInput(user)
    expect(restored).toHaveTextContent('Pending alpha')
    expect(screen.getByText('report.txt')).toBeInTheDocument()
    act(() => restored.focus())
    await user.keyboard('{Control>}a{/Control}{ArrowUp}')
    expect(restored).toHaveTextContent('Earlier alpha')
    expect(screen.queryByText('report.txt')).not.toBeInTheDocument()
    await user.keyboard('{ArrowDown}')
    expect(restored).toHaveTextContent('Pending alpha')
    await user.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith([
        { type: 'text', text: expect.stringMatching(/^Pending alpha *$/) },
        { type: 'file', fileEntryId: templateId }
      ])
    )
  })

  it.each([false, true])(
    'clears only the submitted draft after leaving the coordinator (new edit %s)',
    async (newEdit) => {
      const user = userEvent.setup()
      installFileBridge([])
      const receipt = Promise.withResolvers<boolean>()
      const onSubmit = vi.fn(() => receipt.promise)
      const show = () =>
        render(<PersonalAssistantComposer {...context} onSubmit={onSubmit} />, { wrapper: QuickPanelProvider })
      const view = show()
      const input = await getRichInput(user)
      act(() => input.focus())
      await user.paste('Earlier request')
      await user.keyboard('{Enter}')
      await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
      view.unmount()
      if (newEdit) {
        const reopened = show()
        const editor = await getRichInput(user)
        act(() => editor.focus())
        await user.keyboard('{Control>}a{/Control}')
        await user.paste('Later request')
        reopened.unmount()
      }
      await act(async () => receipt.resolve(true))
      show()
      const restored = await getRichInput(user)
      if (newEdit) expect(restored).toHaveTextContent('Later request')
      else expect(restored).not.toHaveTextContent('Earlier request')
    }
  )

  it.each([true, false])('does not resend a draft reopened before its receipt (accepted %s)', async (accepted) => {
    const user = userEvent.setup()
    installFileBridge([])
    const receipt = Promise.withResolvers<boolean>()
    const onSubmit = vi.fn(() => receipt.promise)
    const show = () =>
      render(<PersonalAssistantComposer {...context} onSubmit={onSubmit} />, { wrapper: QuickPanelProvider })
    const view = show()
    const first = await getRichInput(user)
    act(() => first.focus())
    await user.paste('Pending receipt')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
    view.unmount()
    show()
    const editor = await getRichInput(user)
    const send = screen.getByRole('button', { name: 'Send' })
    expect(send).toHaveAttribute('aria-disabled', 'true')
    await user.click(send)
    await act(async () => receipt.resolve(accepted))
    expect(onSubmit).toHaveBeenCalledOnce()
    if (accepted) {
      expect(editor).not.toHaveTextContent('Pending receipt')
    } else {
      expect(editor).toHaveTextContent('Pending receipt')
      await user.click(screen.getByRole('button', { name: 'Send' }))
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
      expect(onSubmit.mock.calls[1]).toEqual(onSubmit.mock.calls[0])
    }
  })

  it('restores a project file only when returning to the draft, never when editing a recalled message', async () => {
    const user = userEvent.setup()
    const file = { id: crypto.randomUUID(), filename: 'private.txt' }
    installFileBridge([], async () => file)
    const onSubmit = vi.fn().mockResolvedValue(true)
    render(
      <PersonalAssistantComposer
        {...context}
        workspaceId="project"
        entries={[{ id: 'earlier', kind: 'input', text: 'Question', createdAt: 1, attachments: [] }]}
        onSubmit={onSubmit}
      />,
      { wrapper: QuickPanelProvider }
    )
    const input = await getRichInput(user)
    await linkFromMenu(user)
    await within(input).findByText(file.filename)
    act(() => input.focus())
    await user.keyboard('{Control>}a{/Control}{ArrowUp}')
    expect(input).toHaveTextContent('Question')
    expect(input).not.toHaveTextContent(file.filename)
    await user.keyboard('{ArrowDown}')
    await within(input).findByText(file.filename)
    await user.keyboard('{Control>}a{/Control}{ArrowUp}')
    expect(input).toHaveTextContent('Question')
    await user.keyboard('{Control>}a{/Control}')
    await user.paste('Edited question')
    expect(input).not.toHaveTextContent(file.filename)
    await user.keyboard('{Enter}')
    await waitFor(() => expect(onSubmit).toHaveBeenCalledExactlyOnceWith([{ type: 'text', text: 'Edited question' }]))
  })

  it('keeps a global draft when visiting an unrelated work link without typing', async () => {
    const user = userEvent.setup()
    installFileBridge([template])
    const show = (focusKey?: string) =>
      render(<PersonalAssistantComposer {...context} focusKey={focusKey} onSubmit={vi.fn()} />, {
        wrapper: QuickPanelProvider
      })
    const global = show()
    const editor = await getRichInput(user)
    act(() => editor.focus())
    await user.paste('Unsent report')
    await user.click(screen.getByRole('button', { name: 'Upload attachment' }))
    await screen.findByText('report.txt')
    global.unmount()
    const link = show('other-work')
    expect(await getRichInput(user)).not.toHaveTextContent('Unsent report')
    expect(screen.queryByText('report.txt')).not.toBeInTheDocument()
    link.rerender(<PersonalAssistantComposer {...context} onSubmit={vi.fn()} />)
    link.unmount()
    show()
    expect(await getRichInput(user)).toHaveTextContent('Unsent report')
    expect(screen.getByText('report.txt')).toBeInTheDocument()
  })

  it('rejects a late transcript after switching coordinators and inserts dictation into the active draft', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockResolvedValue(true)
    const view = render(<PersonalAssistantComposer {...context} onSubmit={onSubmit} />, { wrapper: QuickPanelProvider })
    const first = await getRichInput(user)
    act(() => first.focus())
    const captured = voiceTargetManager.captureCurrent()
    expect(captured?.sourceEntityId).toBe(context.sessionId)
    view.rerender(<PersonalAssistantComposer {...context} sessionId="project" onSubmit={onSubmit} />)
    const next = await getRichInput(user)
    act(() => next.focus())
    const current = voiceTargetManager.captureCurrent()
    expect(current?.sourceEntityId).toBe('project')
    act(() => {
      expect(voiceTargetManager.insert(captured!, 'late transcript')).toBe('unavailable')
      expect(voiceTargetManager.insert(current!, 'new transcript')).toBe('inserted')
    })
    await user.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledExactlyOnceWith([{ type: 'text', text: 'new transcript' }]))
  })

  it('holds submission while the file picker is open and allows a retry after a picker error', async () => {
    const user = userEvent.setup()
    const { select } = installFileBridge([template])
    const pending = Promise.withResolvers<FileMetadata[]>()
    select.mockReturnValueOnce(pending.promise)
    const onSubmit = vi.fn().mockResolvedValue(true)
    render(<PersonalAssistantComposer {...context} onSubmit={onSubmit} />, { wrapper: QuickPanelProvider })
    const input = await getRichInput(user)
    act(() => input.focus())
    await user.paste('Pending upload')
    const upload = screen.getByRole('button', { name: 'Upload attachment' })
    await user.click(upload)
    await user.click(screen.getByRole('button', { name: 'Send' }))
    expect(onSubmit).not.toHaveBeenCalled()
    await act(async () => pending.reject(new Error('dialog closed')))
    expect(input).toHaveTextContent('Pending upload')
    await user.click(upload)
    await screen.findByText('report.txt')
    await user.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith([
        { type: 'text', text: expect.stringMatching(/^Pending upload *$/) },
        { type: 'file', fileEntryId: templateId }
      ])
    )
  })

  it('sends both same-name files by their managed IDs and omits a removed dropped file', async () => {
    const user = userEvent.setup()
    const { request } = installFileBridge()
    const onSubmit = vi.fn().mockResolvedValue(true)
    render(<PersonalAssistantComposer {...context} onSubmit={onSubmit} focusKey="selected-work" />, {
      wrapper: QuickPanelProvider
    })
    const input = await getRichInput(user)
    act(() => input.focus())
    await user.paste('Compare both reports')
    await user.click(screen.getByRole('button', { name: 'Upload attachment' }))
    expect(await screen.findAllByText('report.txt')).toHaveLength(2)

    const dropSurface = input.closest('[data-ui~="chat.composer"]')
    if (!dropSurface) throw new Error('Composer drop surface missing')
    fireEvent.drop(dropSurface, {
      dataTransfer: { files: [new File(['discard'], 'discard.txt', { type: 'text/plain' })] }
    })
    const removedChip = (await screen.findByText('discard.txt')).closest<HTMLElement>(
      '[data-composer-token-kind="file"]'
    )!
    await user.click(within(removedChip).getByRole('button', { name: 'Delete' }))
    expect(screen.queryByText('discard.txt')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith([
        { type: 'text', text: expect.stringMatching(/^Compare both reports *$/) },
        { type: 'file', fileEntryId: templateId },
        { type: 'file', fileEntryId: unrelatedId }
      ])
    })
    expect(
      request.mock.calls
        .filter(([route]) => route === 'file.create_internal_entry')
        .map(([, input]) => ({
          path: input.path,
          purpose: input.purpose
        }))
    ).toEqual([
      { path: template, purpose: 'personal-assistant-upload' },
      { path: unrelated, purpose: 'personal-assistant-upload' }
    ])
  })

  it('links a project suggestion with Enter after the global editor mounts and drops it when its scope changes', async () => {
    const user = userEvent.setup()
    const live = { id: crypto.randomUUID(), filename: 'report.txt' }
    const { request } = installFileBridge([unrelated], async () => live)
    const onSubmit = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
    const composer = (workspaceId?: string) => (
      <PersonalAssistantComposer
        {...context}
        onSubmit={onSubmit}
        workspaceId={workspaceId}
        workspacePath={workspaceId && '/tmp/template'}
        projectRevision={7}
      />
    )
    const view = render(<PersonalAssistantComposer {...context} disabled onSubmit={onSubmit} />, {
      wrapper: QuickPanelProvider
    })
    await user.click(screen.getByRole('textbox'))
    await act(() => vi.dynamicImportSettled())
    const input = screen.getByRole('textbox', { name: inputLabel })
    expect(input).toHaveAttribute('contenteditable', 'false')
    view.rerender(composer('first'))
    act(() => input.focus())
    await user.keyboard('@')
    await screen.findByRole('button', { name: /report.txt/ })
    expect(screen.queryByRole('button', { name: /archive/ })).not.toBeInTheDocument()
    await user.keyboard('{Enter}')
    await within(input).findByText(live.filename)
    expect(input).not.toHaveTextContent('@')
    expect(request).toHaveBeenCalledWith('ai.personal_assistant.workspace_file.select', {
      workspaceId: 'first',
      suggestion: { path: template, expectedRevision: 7 }
    })
    expect(onSubmit).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledExactlyOnceWith([{ type: 'workspace-file', id: live.id }]))
    await user.click(screen.getByRole('button', { name: 'Upload attachment' }))
    await waitFor(() => expect(within(input).getAllByText(live.filename)).toHaveLength(2))
    view.rerender(composer('second'))
    await waitFor(() => expect(within(input).getAllByText(live.filename)).toHaveLength(1))
    await user.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(onSubmit).toHaveBeenNthCalledWith(2, [{ type: 'file', fileEntryId: unrelatedId }]))
  })

  it('keeps a native selection through initial directory loading, then drops it on relocation or revision change', async () => {
    const user = userEvent.setup()
    const chosen = { id: crypto.randomUUID(), filename: 'pending.txt' }
    const pending = Promise.withResolvers<typeof chosen>()
    installFileBridge([], () => pending.promise)
    const onSubmit = vi.fn().mockResolvedValue(false)
    const composer = (workspacePath?: string, projectRevision = 1) => (
      <PersonalAssistantComposer
        {...context}
        workspaceId="project"
        workspacePath={workspacePath}
        projectRevision={projectRevision}
        onSubmit={onSubmit}
      />
    )
    const view = render(composer(), { wrapper: QuickPanelProvider })
    const input = await getRichInput(user)
    await linkFromMenu(user)
    view.rerender(composer('/tmp/project'))
    await act(async () => pending.resolve(chosen))
    await within(input).findByText(chosen.filename)
    const send = screen.getByRole('button', { name: 'Send' })
    await user.click(send)
    await waitFor(() => expect(onSubmit).toHaveBeenCalledExactlyOnceWith([{ type: 'workspace-file', id: chosen.id }]))
    view.rerender(composer('/tmp/moved'))
    await waitFor(() => expect(within(input).queryByText(chosen.filename)).not.toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'Send' }))
    expect(onSubmit).toHaveBeenCalledTimes(1)
    await linkFromMenu(user)
    await within(input).findByText(chosen.filename)
    view.rerender(composer('/tmp/moved', 2))
    await waitFor(() => expect(within(input).queryByText(chosen.filename)).not.toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'Send' }))
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('discards the picker result after switching projects and sends only an active linked file token', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('agent.input.toolbar.pinned_tools', ['skills', 'permission-mode'])
    const late = Promise.withResolvers<{ id: string; filename: string }>()
    const live = { id: crypto.randomUUID(), filename: 'register.txt' }
    const pick = vi
      .fn()
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(live)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(live)
    const { request } = installFileBridge([template], pick)
    const onSubmit = vi.fn().mockResolvedValue(true)
    const view = render(<PersonalAssistantComposer {...context} onSubmit={onSubmit} workspaceId="first" />, {
      wrapper: QuickPanelProvider
    })
    await getRichInput(user)
    const link = () => linkFromMenu(user)
    await link()
    view.rerender(<PersonalAssistantComposer {...context} onSubmit={onSubmit} workspaceId="second" />)
    await act(async () => late.resolve({ id: crypto.randomUUID(), filename: 'stale.txt' }))
    expect(screen.queryByText('stale.txt')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Input Quick Panel' }))
    await user.click(within(screen.getByTestId('quick-panel')).getByRole('button', { name: 'Upload attachment' }))
    await screen.findByText('report.txt')
    await link()
    const chip = (await screen.findByText(live.filename)).closest<HTMLElement>('[data-composer-token-kind="file"]')!
    await user.click(within(chip).getByRole('button', { name: 'Delete' }))
    await link()
    expect(screen.queryByText(live.filename)).not.toBeInTheDocument()
    expect(screen.getByText('report.txt')).toBeInTheDocument()
    await link()
    await screen.findByText(live.filename)
    await user.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith([
        { type: 'file', fileEntryId: templateId },
        { type: 'workspace-file', id: live.id }
      ])
    )
    expect(request.mock.calls.filter(([route]) => route === 'ai.personal_assistant.workspace_file.select')).toEqual([
      ['ai.personal_assistant.workspace_file.select', { workspaceId: 'first' }],
      ['ai.personal_assistant.workspace_file.select', { workspaceId: 'second' }],
      ['ai.personal_assistant.workspace_file.select', { workspaceId: 'second' }],
      ['ai.personal_assistant.workspace_file.select', { workspaceId: 'second' }]
    ])
  })

  it('sends the current text and file references next turn through a keyboard-accessible action', async () => {
    const user = userEvent.setup()
    const workspaceFile = { id: crypto.randomUUID(), filename: 'register.txt' }
    installFileBridge([template], async () => workspaceFile)
    const onSubmit = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    render(<PersonalAssistantComposer {...context} onSubmit={onSubmit} workspaceId="project" />, {
      wrapper: QuickPanelProvider
    })
    const input = await getRichInput(user)
    const followUp = screen.getByRole('button', { name: 'Send next turn' })
    expect(followUp).toBeDisabled()

    act(() => input.focus())
    await user.paste('Keep my  wording')
    await user.click(screen.getByRole('button', { name: 'Upload attachment' }))
    await screen.findByText('report.txt')
    await linkFromMenu(user)
    await screen.findByText(workspaceFile.filename)

    const parts = [
      { type: 'text', text: expect.stringMatching(/^Keep my {2}wording *$/) },
      { type: 'file', fileEntryId: templateId },
      { type: 'workspace-file', id: workspaceFile.id }
    ]
    act(() => screen.getByRole('button', { name: 'Input Quick Panel' }).focus())
    for (let step = 0; step < 5 && document.activeElement !== followUp; step++) await user.tab()
    expect(followUp).toHaveFocus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(onSubmit).toHaveBeenCalledExactlyOnceWith(parts, { followUp: true }))
    await waitFor(() => expect(followUp).toBeEnabled())
    expect(input).toHaveFocus()
    expect(input).toHaveTextContent('Keep my wording')
    expect(screen.getByText('report.txt')).toBeInTheDocument()
    expect(screen.getByText(workspaceFile.filename)).toBeInTheDocument()

    await user.click(followUp)
    await waitFor(() => expect(onSubmit).toHaveBeenNthCalledWith(2, parts, { followUp: true }))
    await waitFor(() => expect(input).not.toHaveTextContent('Keep my wording'))
    expect(screen.queryByText('report.txt')).not.toBeInTheDocument()
    expect(screen.queryByText(workspaceFile.filename)).not.toBeInTheDocument()
    expect(followUp).toBeDisabled()
    expect(input).toHaveFocus()
  })

  it('ignores composing Enter and retains a rejected draft for a single retry', async () => {
    const user = userEvent.setup()
    installFileBridge([template])
    const pending = Promise.withResolvers<boolean>()
    const onSubmit = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(true)
    render(<PersonalAssistantComposer {...context} onSubmit={onSubmit} focusKey="selected-work" />, {
      wrapper: QuickPanelProvider
    })
    const input = await getRichInput(user)
    act(() => input.focus())
    await user.paste('Compare the report')
    await user.click(screen.getByRole('button', { name: 'Upload attachment' }))
    await screen.findByText('report.txt')

    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    })
    expect(onSubmit).not.toHaveBeenCalled()
    act(() => {
      fireEvent.keyDown(input, { key: 'Enter' })
      fireEvent.keyDown(input, { key: 'Enter' })
    })
    const parts = [
      { type: 'text', text: expect.stringMatching(/^Compare the report *$/) },
      { type: 'file', fileEntryId: templateId }
    ]
    await waitFor(() => expect(onSubmit).toHaveBeenCalledExactlyOnceWith(parts))

    await act(async () => pending.resolve(false))
    expect(input).toHaveTextContent('Compare the report')
    expect(screen.getByText('report.txt')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit).toHaveBeenNthCalledWith(2, parts)
    await waitFor(() => expect(input).not.toHaveTextContent('Compare the report'))
    expect(screen.queryByText('report.txt')).not.toBeInTheDocument()

    act(() => input.focus())
    await user.keyboard('K')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(onSubmit).toHaveBeenNthCalledWith(3, [{ type: 'text', text: 'K' }]))
  })

  it('submits pasted text as a managed attachment when the file preference is enabled', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('chat.input.paste_long_text_as_file', true)
    MockUsePreferenceUtils.setPreferenceValue('chat.input.paste_long_text_threshold', 5)
    const { write } = installFileBridge()
    const onSubmit = vi.fn().mockResolvedValue(true)
    render(<PersonalAssistantComposer {...context} onSubmit={onSubmit} focusKey="selected-work" />, {
      wrapper: QuickPanelProvider
    })
    const input = await getRichInput(user)
    act(() => input.focus())
    await user.paste('Use these notes as source material.')
    await screen.findByText('Pasted text.txt')
    await user.click(screen.getByRole('button', { name: 'Send' }))

    expect(write).toHaveBeenCalledWith(pastedText, 'Use these notes as source material.')
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith([
        { type: 'file', fileEntryId: pastedTextId, composerFileKind: 'pasted-text' }
      ])
    )
  })

  it('shows single-line activity within the character limit without a 14em width cap and falls back when overlong', () => {
    vi.useFakeTimers()
    try {
      const longValid = 'Checking repository history and delegating release summary'
      expect(longValid.length).toBeLessThanOrEqual(MAX_COORDINATOR_ACTIVITY_LENGTH)
      const overlong = 'x'.repeat(MAX_COORDINATOR_ACTIVITY_LENGTH + 1)
      const renderWithActivity = (activity?: string) => (
        <PersonalAssistantComposer
          {...context}
          entries={[
            { id: '1', kind: 'input', text: 'Check', createdAt: 1, attachments: [], state: 'processing', activity }
          ]}
          onSubmit={vi.fn().mockResolvedValue(true)}
        />
      )

      const view = render(renderWithActivity(longValid), { wrapper: QuickPanelProvider })
      expect(screen.queryByRole('status', { name: enUs['personal_assistant.working'] })).not.toBeInTheDocument()

      act(() => {
        vi.advanceTimersByTime(300)
      })
      const status = screen.getByRole('status', { name: enUs['personal_assistant.working'] })
      const floating = status.closest<HTMLElement>('[data-pa-thinking-floating]')
      expect(floating).not.toBeNull()
      expect(floating).toHaveClass('absolute', 'bottom-full', 'pointer-events-none')
      expect(floating).not.toHaveClass('w-full')
      expect(floating).not.toHaveClass('bg-background')
      expect(status).toHaveClass('inline-flex', 'bg-popover')
      expect(status).toHaveTextContent(longValid)
      expect(status.querySelector('[class*="14em"]')).toBeNull()

      view.rerender(renderWithActivity(overlong))
      expect(status).toHaveTextContent(enUs['personal_assistant.working'])
      expect(status).not.toHaveTextContent(overlong)

      view.rerender(renderWithActivity('Line 1\nLine 2'))
      expect(status).toHaveTextContent(enUs['personal_assistant.working'])
    } finally {
      vi.useRealTimers()
    }
  })
})
