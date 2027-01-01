import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { expect, it, vi } from 'vitest'

import { PopupHost } from '@renderer/components/PopupHost'

import TextFilePreviewPopup from '../TextFilePreviewPopup'

const editorModule = vi.hoisted(() => {
  let release!: () => void
  const ready = new Promise<void>((resolve) => {
    release = resolve
  })
  return { ready, release }
})

vi.mock('@cherrystudio/ui', async (importOriginal) => await importOriginal())
vi.mock('@renderer/services/popup', async (importOriginal) => await importOriginal())
vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({ activeCodeTheme: 'github-light', isCodeThemeDark: false })
}))

vi.mock('@pierre/diffs/edit', async () => {
  await editorModule.ready
  return { Editor: class {} }
})

vi.mock('@pierre/diffs/react', async () => {
  const { createContext } = await import('react')
  return {
    EditProvider: ({ children }: { children: ReactNode }) => children,
    File: ({ file }: { file: { contents: string } }) => <pre>{file.contents}</pre>,
    useWorkerPool: () => undefined,
    VirtualizerContext: createContext(null),
    WorkerPoolContextProvider: ({ children }: { children: ReactNode }) => children
  }
})

vi.mock('@pierre/diffs', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Virtualizer: class {
    setup() {}
    cleanUp() {}
  }
}))

it.each([undefined, 'ts'])('lets Tab reach the attachment scroll region (%s)', async (extension) => {
  const user = userEvent.setup()
  render(<PopupHost />)

  let result!: Promise<void>
  act(() => {
    result = TextFilePreviewPopup.show('Attachment content', 'Example attachment', extension)
  })
  try {
    const viewport = await screen.findByRole('region', { name: 'Example attachment' })
    expect(viewport).toHaveTextContent('Attachment content')
    expect(viewport).toHaveClass('overflow-auto')
    act(() => screen.getByRole('button', { name: /close/i }).focus())
    await user.tab({ shift: true })
    expect(viewport).toHaveFocus()
    if (extension) {
      await act(async () => {
        editorModule.release()
        await import('@pierre/diffs/edit')
      })
      expect(viewport).toHaveFocus()
    }
    await user.keyboard('{Escape}')
    await expect(result).resolves.toBeUndefined()
  } finally {
    act(() => TextFilePreviewPopup.hide())
  }
})

it.each(['Escape', 'Close'])('returns focus to the original attachment after %s', async (dismissal) => {
  const user = userEvent.setup()
  render(
    <>
      <button type="button">Attachment</button>
      <button type="button">Next control</button>
      <PopupHost />
    </>
  )

  await user.tab()
  const attachment = screen.getByRole('button', { name: 'Attachment' })
  expect(attachment).toHaveFocus()
  await user.tab()
  expect(screen.getByRole('button', { name: 'Next control' })).toHaveFocus()

  act(() => {
    void TextFilePreviewPopup.show('Attachment content', 'Example attachment', undefined, attachment)
  })
  try {
    const viewport = await screen.findByRole('region', { name: 'Example attachment' })
    expect(viewport).toHaveFocus()
    if (dismissal === 'Escape') await user.keyboard('{Escape}')
    else await user.click(screen.getByRole('button', { name: /close/i }))
    await waitFor(() => expect(attachment).toHaveFocus())
  } finally {
    act(() => TextFilePreviewPopup.hide())
  }
})
