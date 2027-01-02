import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import type { FileEntry } from '@shared/data/types/file'

import { usePaintingComposerInputFiles } from '../../hooks/usePaintingComposerInputFiles'
import { PaintingImageAddButton } from '../PaintingImageGallery'

const runtime = vi.hoisted(() => ({ files: [] as ComposerAttachment[], setFiles: vi.fn() }))
vi.mock('@renderer/components/composer/ComposerToolRuntime', () => ({
  useComposerToolState: () => ({ files: runtime.files, extensions: ['.png'] }),
  useComposerToolDispatch: () => ({ setFiles: runtime.setFiles })
}))

it('imports a result URL, resolves its local path and materializes a real reference entry', async () => {
  await i18n.changeLanguage('en-US')
  const entry = {
    id: 'download',
    name: 'result',
    ext: 'png',
    size: 100,
    origin: 'internal',
    createdAt: Date.now()
  } as unknown as FileEntry
  const imported = { ...entry, id: 'reference' }
  const createInternalEntry = vi.fn().mockResolvedValueOnce(entry).mockResolvedValueOnce(imported)
  const getPhysicalPath = vi.fn().mockResolvedValue('/cache/download.png')
  vi.mocked(window.api.ipcApi.request).mockImplementation(async (route, input) => {
    if (route === 'file.create_internal_entry') return { ok: true, data: await createInternalEntry(input) }
    if (route === 'file.get_physical_path') return { ok: true, data: await getPhysicalPath(input) }
    return undefined
  })
  let materialize!: ReturnType<typeof usePaintingComposerInputFiles>['materializeInputs']
  function Harness() {
    const [files, setFiles] = useState<ComposerAttachment[]>([])
    runtime.files = files
    runtime.setFiles = setFiles as typeof runtime.setFiles
    materialize = usePaintingComposerInputFiles({
      paintingId: 'url',
      inputFiles: [],
      files,
      setFiles,
      inputCapability: 'accept',
      providerId: 'doubao'
    }).materializeInputs
    return <PaintingImageAddButton />
  }
  render(<Harness />)
  fireEvent.click(screen.getByRole('button', { name: 'Add image' }))
  fireEvent.click(screen.getByRole('button', { name: 'Add from URL' }))
  const urlInput = screen.getByRole('textbox', { name: 'Add from URL' })
  const add = screen.getByRole('button', { name: 'Add' })
  fireEvent.change(urlInput, { target: { value: 'https://' } })
  fireEvent.click(add)
  expect(screen.getByRole('alert')).toHaveTextContent('Invalid image URL')
  expect(urlInput).toHaveAccessibleDescription('Invalid image URL')
  expect(urlInput).toHaveFocus()
  expect(createInternalEntry).not.toHaveBeenCalled()

  fireEvent.change(urlInput, {
    target: { value: 'https://example.com/result.png' }
  })
  expect(screen.getByRole('alert')).toBeEmptyDOMElement()
  fireEvent.click(add)
  await waitFor(() => expect(runtime.files).toHaveLength(1))
  expect(createInternalEntry).toHaveBeenNthCalledWith(1, {
    source: 'url',
    url: 'https://example.com/result.png',
    cleanupPolicy: 'delete_when_unreferenced'
  })
  expect(runtime.files[0].path).toBe('/cache/download.png')
  let result: Awaited<ReturnType<typeof materialize>> | undefined
  await act(async () => {
    result = await materialize()
  })
  expect(result).toEqual({ entries: [imported], complete: true })
  expect(createInternalEntry).toHaveBeenNthCalledWith(2, {
    source: 'path',
    path: '/cache/download.png',
    cleanupPolicy: 'delete_when_unreferenced'
  })
})

it('rejects downloaded URL images outside supported extensions without attaching them', async () => {
  await i18n.changeLanguage('en-US')
  const toastInfo = vi.spyOn(toast, 'info').mockImplementation(() => '')
  const heicEntry = {
    id: 'download-heic',
    name: 'photo',
    ext: 'heic',
    size: 100,
    origin: 'internal',
    createdAt: Date.now()
  } as unknown as FileEntry
  vi.mocked(window.api.ipcApi.request).mockImplementation(async (route) => {
    if (route === 'file.create_internal_entry') return { ok: true, data: heicEntry }
    if (route === 'file.get_physical_path') return { ok: true, data: '/cache/download-heic.heic' }
    return undefined
  })

  function Harness() {
    const [files, setFiles] = useState<ComposerAttachment[]>([])
    runtime.files = files
    runtime.setFiles = setFiles as typeof runtime.setFiles
    return <PaintingImageAddButton />
  }

  render(<Harness />)
  fireEvent.click(screen.getByRole('button', { name: 'Add image' }))
  fireEvent.click(screen.getByRole('button', { name: 'Add from URL' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Add from URL' }), {
    target: { value: 'https://example.com/photo.heic' }
  })
  fireEvent.click(screen.getByRole('button', { name: 'Add' }))

  await waitFor(() => expect(toastInfo).toHaveBeenCalledWith('1 file is not supported'))
  expect(runtime.files).toHaveLength(0)
  expect(screen.getByRole('textbox', { name: 'Add from URL' })).toHaveValue('https://example.com/photo.heic')
  toastInfo.mockRestore()
})
