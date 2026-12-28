import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'

const importMocks = vi.hoisted(() => ({
  importAssistant: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn()
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof CherryStudioUi>()
  return actual
})

vi.mock('@renderer/hooks/resourceCatalog/assistantAdapter', () => ({
  useImportAssistantMutation: () => ({ importAssistant: importMocks.importAssistant })
}))

vi.mock('@renderer/services/toast', () => ({
  toast: {
    error: importMocks.toastError,
    success: importMocks.toastSuccess
  }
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

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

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

  const submitButton = () => screen.getByRole('button', { name: i18n.t('library.import_dialog.clipboard.button') })
  const submittedNames = () => importMocks.importAssistant.mock.calls.map(([dto]) => dto.name)
  const recordsFor = (...names: string[]) => names.map((name) => ({ name, prompt: 'p' }))

  async function importClipboard(records: unknown) {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    const { rerender } = render(<ImportAssistantDialog open onOpenChange={onOpenChange} />)
    const selectClipboard = () =>
      user.click(screen.getByRole('tab', { name: i18n.t('library.import_dialog.tab.clipboard') }))
    const submit = async (batch: unknown) => {
      const input = await screen.findByPlaceholderText(i18n.t('library.import_dialog.clipboard.placeholder'))
      await user.clear(input)
      await user.paste(JSON.stringify(batch))
      await user.click(submitButton())
    }
    await selectClipboard()
    await submit(records)
    return {
      user,
      submit,
      selectClipboard,
      setOpen: (open: boolean) => rerender(<ImportAssistantDialog open={open} onOpenChange={onOpenChange} />)
    }
  }

  it('only submits the corrected blank entry on retry in the original dialog', async () => {
    const valid = { name: 'Valid', prompt: 'p2' }
    const batch = [{ name: '', prompt: 'p1' }, valid]
    const { submit } = await importClipboard(batch)
    expect(await screen.findByRole('alert')).toHaveTextContent('成功 1 个，失败 1 个')
    expect(screen.getByRole('textbox')).toHaveValue(JSON.stringify(batch))
    expect(submittedNames()).toEqual(['Valid'])
    await submit([{ name: 'Fixed', prompt: 'p1' }, valid])
    expect(submittedNames()).toEqual(['Valid', 'Fixed'])
    expect(importMocks.toastSuccess).toHaveBeenCalledWith(i18n.t('message.agents.imported', { count: 1 }))
  })

  it('skips prior successes on unchanged and reordered multi-step retries', async () => {
    const { user, submit } = await importClipboard(recordsFor('A', '', 'B', ''))
    await user.click(submitButton())
    expect(submittedNames()).toEqual(['A', 'B'])
    await submit(recordsFor('B', 'C', 'A', ''))
    expect(submittedNames()).toEqual(['A', 'B', 'C'])
    await submit(recordsFor('B', 'C', 'A', 'D'))
    expect(submittedNames()).toEqual(['A', 'B', 'C', 'D'])
  })

  it.each(['Fixed', 'Same'])('preserves duplicate source records when correcting a blank to %s', async (name) => {
    const { submit } = await importClipboard(recordsFor('Same', 'Same', ''))
    expect(submittedNames()).toEqual(['Same', 'Same'])
    await submit(recordsFor('Same', 'Same', name))
    expect(submittedNames()).toEqual(['Same', 'Same', name])
  })

  it('allows another import after closing and reopening', async () => {
    const { setOpen, selectClipboard, submit } = await importClipboard(recordsFor('A', ''))
    setOpen(false)
    setOpen(true)
    await selectClipboard()
    await submit(recordsFor('A'))
    expect(submittedNames()).toEqual(['A', 'A'])
  })

  it('imports every valid record once and blocks clicks until auto-close', async () => {
    const { user } = await importClipboard(recordsFor('A', 'B'))
    expect(importMocks.toastSuccess).toHaveBeenCalledWith(i18n.t('message.agents.imported', { count: 2 }))
    await user.click(submitButton())
    expect(submittedNames()).toEqual(['A', 'B'])
    expect(submitButton()).toBeDisabled()
  })

  it('retries a rejected request but skips the identical record that succeeded', async () => {
    importMocks.importAssistant.mockRejectedValueOnce(new Error('create failed'))
    const batch = recordsFor('Same', 'Same')
    const { user } = await importClipboard(batch)
    expect(await screen.findByRole('alert')).toHaveTextContent('create failed')
    await user.click(submitButton())
    expect(submittedNames()).toEqual(['Same', 'Same', 'Same'])
    expect(importMocks.toastSuccess).toHaveBeenCalledWith(i18n.t('message.agents.imported', { count: 1 }))
  })

  it('blocks a synchronous second submit before the loading state renders', async () => {
    importMocks.importAssistant.mockImplementationOnce(async () => {
      submitButton().click()
      return {}
    })
    await importClipboard(recordsFor('A'))
    expect(submittedNames()).toEqual(['A'])
  })

  it('stops a late batch after the dialog closes and leaves the new session untouched', async () => {
    const pending = Promise.withResolvers<void>()
    importMocks.importAssistant.mockReturnValueOnce(pending.promise)
    const { setOpen, selectClipboard, submit } = await importClipboard(recordsFor('A', 'B'))
    setOpen(false)
    setOpen(true)
    await act(async () => pending.resolve())
    expect(submittedNames()).toEqual(['A'])
    expect(importMocks.toastSuccess).not.toHaveBeenCalled()
    await selectClipboard()
    await submit(recordsFor('A'))
    expect(submittedNames()).toEqual(['A', 'A'])
  })

  it('locks URL submission through download, import and auto-close', async () => {
    const user = userEvent.setup()
    const download = Promise.withResolvers<Response>()
    const write = Promise.withResolvers<void>()
    const fetchUrl = vi.fn().mockReturnValue(download.promise)
    vi.stubGlobal('fetch', fetchUrl)
    importMocks.importAssistant.mockReturnValueOnce(write.promise)
    render(<ImportAssistantDialog open onOpenChange={vi.fn()} />)
    await user.click(screen.getByRole('tab', { name: i18n.t('library.import_dialog.tab.url') }))
    await user.click(await screen.findByRole('textbox'))
    await user.paste('https://gist.githubusercontent.com/user/id/raw/a.json')
    const button = screen.getByRole('button', { name: i18n.t('library.import_dialog.url.button') })
    await user.dblClick(button)
    expect(button).toBeDisabled()
    await act(async () => download.resolve(new Response(JSON.stringify(recordsFor('A')))))
    expect(submittedNames()).toEqual(['A'])
    expect(button).toBeDisabled()
    await act(async () => write.resolve())
    await user.click(button)
    expect(fetchUrl).toHaveBeenCalledTimes(1)
    expect(button).toBeDisabled()
  })

  it('keeps file successes across drops without consuming clipboard records', async () => {
    const user = userEvent.setup()
    render(<ImportAssistantDialog open onOpenChange={vi.fn()} />)
    const content = JSON.stringify(recordsFor('A'))
    const file = new File([content], 'assistants.json', { type: 'application/json' })
    file.text = async () => content
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
    for (const count of [1, 2]) {
      fireEvent.change(input, { target: { files: [file] } })
      await waitFor(() => expect(importMocks.toastSuccess).toHaveBeenCalledTimes(count))
    }
    expect(submittedNames()).toEqual(['A'])
    await user.click(screen.getByRole('tab', { name: i18n.t('library.import_dialog.tab.clipboard') }))
    await user.click(await screen.findByRole('textbox'))
    await user.paste(content)
    await user.click(submitButton())
    expect(submittedNames()).toEqual(['A', 'A'])
  })

  it.each(['   ', '', '\t　'])('explains a blank assistant name (%j) before sending the import', async (name) => {
    await importClipboard({ name, prompt: 'Valid prompt' })
    expect(await screen.findByRole('alert')).toHaveTextContent('导入失败：助手名称不能为空')
    expect(importMocks.importAssistant).not.toHaveBeenCalled()
  })

  it('reports the unnamed entry in Chinese and imports the next valid assistant', async () => {
    await importClipboard([
      { name: '  ', prompt: 'Valid' },
      { name: '编辑', prompt: '' }
    ])
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('成功 1 个，失败 1 个')
    expect(alert).toHaveTextContent('未命名：助手名称不能为空')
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
})
