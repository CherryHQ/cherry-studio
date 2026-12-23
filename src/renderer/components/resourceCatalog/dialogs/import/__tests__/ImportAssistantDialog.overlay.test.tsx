import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import type * as AppErrorDetailService from '@renderer/services/AppErrorDetailService'

const importMocks = vi.hoisted(() => ({
  importAssistant: vi.fn(),
  openErrorDetail: vi.fn().mockResolvedValue('opened'),
  toastError: vi.fn(),
  toastInlineError: vi.fn(),
  toastSuccess: vi.fn()
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof CherryStudioUi>()
  return actual
})

vi.mock('@renderer/hooks/resourceCatalog/assistantAdapter', () => ({
  useImportAssistantMutation: () => ({ importAssistant: importMocks.importAssistant })
}))

vi.mock('@renderer/services/AppErrorDetailService', async (importOriginal) => ({
  ...(await importOriginal<typeof AppErrorDetailService>()),
  appErrorDetailService: { openAppErrorDetail: importMocks.openErrorDetail }
}))

vi.mock('@renderer/services/toast', () => ({
  toast: {
    error: importMocks.toastError,
    success: importMocks.toastSuccess
  },
  toastInlineError: importMocks.toastInlineError
}))

import { ImportAssistantDialog } from '../ImportAssistantDialog'

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN')
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  if (!HTMLElement.prototype.hasPointerCapture) {
    HTMLElement.prototype.hasPointerCapture = () => false
  }
  if (!HTMLElement.prototype.releasePointerCapture) {
    HTMLElement.prototype.releasePointerCapture = () => {}
  }
  if (!HTMLElement.prototype.setPointerCapture) {
    HTMLElement.prototype.setPointerCapture = () => {}
  }
})

afterEach(cleanup)

beforeEach(() => {
  vi.clearAllMocks()
  importMocks.importAssistant.mockImplementation(async ({ name }) => {
    if (!name.trim()) throw new Error('Request validation failed')
    return {}
  })
})

describe('ImportAssistantDialog', () => {
  it('closes when clicking the overlay while idle', () => {
    const onOpenChange = vi.fn()

    render(<ImportAssistantDialog open onOpenChange={onOpenChange} />)

    const overlay = document.querySelector('[data-slot="dialog-overlay"]')
    expect(overlay).toBeInTheDocument()

    fireEvent.click(overlay!)

    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  async function importClipboard(records: unknown) {
    const user = userEvent.setup()
    render(<ImportAssistantDialog open onOpenChange={vi.fn()} />)
    await user.click(screen.getByRole('tab', { name: i18n.t('library.import_dialog.tab.clipboard') }))
    fireEvent.change(await screen.findByPlaceholderText(i18n.t('library.import_dialog.clipboard.placeholder')), {
      target: { value: JSON.stringify(records) }
    })
    await user.click(screen.getByRole('button', { name: i18n.t('library.import_dialog.clipboard.button') }))
  }

  it.each(['   ', '', '\t　'])('explains a blank assistant name (%j) before sending the import', async (name) => {
    await importClipboard({ name, prompt: 'Valid prompt' })
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('导入失败')
    expect(alert).toHaveTextContent('助手名称不能为空')
    expect(importMocks.importAssistant).not.toHaveBeenCalled()
  })

  it('reports the unnamed entry in Chinese and imports the next valid assistant', async () => {
    await importClipboard([
      { name: '  ', prompt: 'Valid' },
      { name: '编辑', prompt: '' }
    ])
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('成功 1 个，失败 1 个')
    expect(alert).toHaveTextContent('未命名')
    expect(alert).toHaveTextContent('助手名称不能为空')
    expect(importMocks.importAssistant.mock.calls.map(([dto]) => dto.name)).toEqual(['编辑'])
  })

  it('delegates normalized group resolution to each atomic import request', async () => {
    importMocks.importAssistant.mockRejectedValue(new Error('create failed'))
    await importClipboard([
      { name: 'First', prompt: 'first prompt', group: [' work '] },
      { name: 'Second', prompt: 'second prompt', group: ['work'] }
    ])

    await waitFor(() => expect(importMocks.importAssistant).toHaveBeenCalledTimes(2))
    expect(importMocks.importAssistant).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ name: 'First', groupName: 'work' })
    )
    expect(importMocks.importAssistant).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ name: 'Second', groupName: 'work' })
    )
  })

  // A second Details entry in the toast would be a separate occurrence that Doctor analysis cannot share.
  it('reports a failed import by its translated summary and keeps the raw reason behind its only Details', async () => {
    const user = userEvent.setup()
    const cause = new Error('UNIQUE constraint failed: assistant.name')
    importMocks.importAssistant.mockRejectedValue(cause)
    render(<ImportAssistantDialog open onOpenChange={vi.fn()} />)

    await user.click(screen.getByRole('tab', { name: i18n.t('library.import_dialog.tab.clipboard') }))
    fireEvent.change(await screen.findByPlaceholderText(i18n.t('library.import_dialog.clipboard.placeholder')), {
      target: { value: JSON.stringify([{ name: 'First', prompt: 'first prompt' }]) }
    })
    fireEvent.click(screen.getByRole('button', { name: i18n.t('library.import_dialog.clipboard.button') }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(i18n.t('library.import_dialog.failure'))
    expect(alert).not.toHaveTextContent(cause.message)
    await user.click(within(alert).getByRole('button', { name: i18n.t('common.detail') }))
    await waitFor(() => expect(importMocks.openErrorDetail).toHaveBeenCalledTimes(1))
    expect(importMocks.openErrorDetail.mock.calls[0][0].context).toMatchObject({
      message: cause.message,
      operation: 'assistant.import'
    })
    expect(importMocks.toastInlineError).toHaveBeenCalledWith(i18n.t('library.import_dialog.failure'))
    expect(importMocks.toastError).not.toHaveBeenCalled()
  })

  it.each([404, 429])('keeps the HTTP %s status of a failed URL fetch in its Details', async (status) => {
    const user = userEvent.setup()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('nope', { status }))
    render(<ImportAssistantDialog open onOpenChange={vi.fn()} />)

    await user.click(screen.getByRole('tab', { name: i18n.t('library.import_dialog.tab.url') }))
    fireEvent.change(await screen.findByPlaceholderText('https://gist.github.com/...'), {
      target: { value: 'https://gist.githubusercontent.com/someone/assistant.json' }
    })
    fireEvent.click(screen.getByRole('button', { name: i18n.t('library.import_dialog.url.button') }))

    const alert = await screen.findByRole('alert')
    await user.click(within(alert).getByRole('button', { name: i18n.t('common.detail') }))
    await waitFor(() => expect(importMocks.openErrorDetail).toHaveBeenCalledTimes(1))
    expect(importMocks.openErrorDetail.mock.calls[0][0].context.statusCode).toBe(status)
    fetchMock.mockRestore()
  })
})
