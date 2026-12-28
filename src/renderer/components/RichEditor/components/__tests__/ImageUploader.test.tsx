import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

vi.unmock('@cherrystudio/ui')

import { ImageUploader } from '../ImageUploader'

afterEach(() => vi.restoreAllMocks())

it('does not submit a cancelled image or close the reopened uploader when the read finishes', async () => {
  const user = userEvent.setup()
  const onImageSelect = vi.fn()
  const onClose = vi.fn()
  const view = (visible: boolean) => <ImageUploader visible={visible} onImageSelect={onImageSelect} onClose={onClose} />
  const { rerender } = render(view(true))
  const read = vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(() => {})
  const input = screen.getByRole('dialog').querySelector<HTMLInputElement>('input[type="file"]')!
  await user.upload(input, new File(['image'], 'photo.png', { type: 'image/png' }))
  expect(read).toHaveBeenCalledOnce()

  await user.keyboard('{Escape}')
  expect(onClose).toHaveBeenCalledOnce()
  rerender(view(false))
  rerender(view(true))

  const reader = read.mock.contexts[0] as FileReader
  Object.defineProperty(reader, 'result', { value: 'data:image/png;base64,aW1hZ2U=' })
  await act(async () => {
    reader.dispatchEvent(new ProgressEvent('load'))
  })

  expect(onImageSelect).not.toHaveBeenCalled()
  expect(onClose).toHaveBeenCalledOnce()
})
