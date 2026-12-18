import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import enUs from '@renderer/i18n/locales/en-us.json'
import type { FileMetadata } from '@renderer/types/file'
import { FILE_TYPE } from '@shared/types/file'

import PersonalAssistantComposer from '../PersonalAssistantComposer'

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

function installFileBridge(pickedPaths = [template, unrelated]) {
  const select = vi.fn(async () => pickedPaths.map(metadata))
  const request = vi.fn(async (route: string, input: { path?: string; id?: string; purpose?: string }) => {
    switch (route) {
      case 'file.create_internal_entry':
        return { ok: true, data: { id: pathsToIds.get(input.path!) } }
      case 'file.get_physical_path':
        return { ok: true, data: `/tmp/cherry-storage/${input.id}.txt` }
      case 'file.get_metadata':
        return { ok: true, data: { kind: 'file', mime: 'text/plain', type: FILE_TYPE.TEXT, createdAt: 0, size: 12 } }
      default:
        throw new Error(`Unexpected route ${route}`)
    }
  })
  const write = vi.fn(async () => undefined)
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: {
      ...window.api,
      file: {
        ...window.api.file,
        select,
        getPathForFile: () => discard,
        createTempFile: async () => pastedText,
        write
      },
      ipcApi: { ...window.api.ipcApi, request }
    }
  })
  return { request, write }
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

const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
const rangeBounds = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect')

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  MockUsePreferenceUtils.resetMocks()
  MockUsePreferenceUtils.setPreferenceValue('chat.message.font_size', 14)
  MockUsePreferenceUtils.setPreferenceValue('chat.input.send_message_shortcut', ['Enter'])
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => new DOMRect() }
  })
})

afterEach(() => {
  cleanup()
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
  it('sends both same-name files by their managed IDs and omits a removed dropped file', async () => {
    const user = userEvent.setup()
    const { request } = installFileBridge()
    const onSubmit = vi.fn().mockResolvedValue(true)
    render(<PersonalAssistantComposer onSubmit={onSubmit} focusKey="selected-work" />)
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

  it('ignores composing Enter and retains a rejected draft for a single retry', async () => {
    const user = userEvent.setup()
    installFileBridge([template])
    const pending = Promise.withResolvers<boolean>()
    const onSubmit = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(true)
    render(<PersonalAssistantComposer onSubmit={onSubmit} focusKey="selected-work" />)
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
    render(<PersonalAssistantComposer onSubmit={onSubmit} focusKey="selected-work" />)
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
})
