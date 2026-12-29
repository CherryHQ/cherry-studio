import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const mockPreviewClose = vi.fn()

vi.mock('@renderer/components/ImageViewer', () => ({
  default: ({
    src,
    alt,
    preview
  }: {
    src: string
    alt?: string
    preview?: {
      items?: { id: string; src: string; alt?: string }[]
      toolbarActions?: {
        id: string
        label: string
        onSelect: (item: { id: string; src: string; alt?: string }, context: { close: () => void }) => void
      }[]
    }
  }) => (
    <div data-testid="image-viewer-tile">
      <img src={src} alt={alt} />
      {preview?.toolbarActions?.map((action) => (
        <button
          key={action.id}
          type="button"
          onClick={() => action.onSelect({ id: src, src, alt }, { close: mockPreviewClose })}>
          {action.label}
        </button>
      ))}
    </div>
  )
}))

vi.mock('@renderer/components/HorizontalScrollContainer', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}))

const state: { files: any[]; extensions: string[] } = { files: [], extensions: ['.png', '.jpg'] }
const setFiles = vi.fn()

vi.mock('@renderer/components/composer/ComposerToolRuntime', () => ({
  useComposerToolState: () => state,
  useComposerToolDispatch: () => ({ setFiles })
}))

vi.mock('@shared/utils/file', () => ({ toSafeFileUrl: (path: string) => `safe://${path}` }))

vi.mock('@renderer/utils/message/composerAttachment', () => ({
  toComposerAttachments: (metas: { path: string; name: string }[]) =>
    metas.map((m) => ({
      fileTokenSourceId: m.path,
      path: m.path,
      name: m.name,
      origin_name: m.name,
      ext: '.png',
      size: 0,
      type: 'image'
    }))
}))

const { PaintingImageGallery, PaintingImageAddButton } = await import('../PaintingImageGallery')

const makeFile = (id: string) => ({
  fileTokenSourceId: id,
  path: `/tmp/${id}.png`,
  name: `${id}.png`,
  origin_name: `${id}.png`,
  ext: '.png',
  size: 1,
  type: 'image'
})

const mockSelect = vi.fn()

beforeEach(() => {
  state.files = []
  state.extensions = ['.png', '.jpg']
  setFiles.mockReset()
  mockSelect.mockReset()
  mockPreviewClose.mockReset()
  Object.defineProperty(window, 'api', { value: { file: { select: mockSelect } }, configurable: true })
})

describe('PaintingImageAddButton', () => {
  it('appends picked images to files when clicked', async () => {
    mockSelect.mockResolvedValue([{ path: '/tmp/c.png', name: 'c.png' }])
    render(<PaintingImageAddButton />)

    fireEvent.click(screen.getByRole('button', { name: 'paintings.add_image' }))
    fireEvent.click(screen.getByRole('button', { name: 'paintings.button.select.image' }))

    await waitFor(() => expect(setFiles).toHaveBeenCalled())
    // The picker filters to the composer's image extensions (leading dot stripped).
    expect(mockSelect).toHaveBeenCalledWith(
      expect.objectContaining({ filters: [expect.objectContaining({ extensions: ['png', 'jpg'] })] })
    )
    const updater = setFiles.mock.calls[0][0]
    expect(updater([makeFile('a')])).toEqual([
      makeFile('a'),
      expect.objectContaining({ fileTokenSourceId: '/tmp/c.png' })
    ])
  })
})

describe('PaintingImageGallery', () => {
  it('renders nothing when there are no images', () => {
    const { container } = render(<PaintingImageGallery />)
    expect(container).toBeEmptyDOMElement()
  })

  it('renders one preview tile per image', () => {
    state.files = [makeFile('a'), makeFile('b')]
    render(<PaintingImageGallery />)

    expect(screen.getAllByRole('img')).toHaveLength(2)
  })

  it('ignores non-image attachments (e.g. a pasted-text .txt)', () => {
    state.files = [makeFile('pic'), { ...makeFile('note'), ext: '.txt', type: 'text', origin_name: 'note.txt' }]
    render(<PaintingImageGallery />)

    // Only the image renders; the .txt attachment is filtered out.
    expect(screen.getAllByRole('img')).toHaveLength(1)
  })

  it('removes an image by fileTokenSourceId when its × is clicked', () => {
    state.files = [makeFile('a'), makeFile('b')]
    render(<PaintingImageGallery />)

    fireEvent.click(screen.getAllByRole('button', { name: 'common.delete' })[0])

    expect(setFiles).toHaveBeenCalledTimes(1)
    const updater = setFiles.mock.calls[0][0]
    expect(updater([makeFile('a'), makeFile('b')])).toEqual([makeFile('b')])
  })

  it('exposes the mask edit action only on the first reference image preview', () => {
    state.files = [makeFile('a'), makeFile('b')]
    const onEditMask = vi.fn()
    render(<PaintingImageGallery maskEditable onEditMask={onEditMask} />)

    const tiles = screen.getAllByTestId('image-viewer-tile')
    const editButtons = screen.getAllByRole('button', { name: 'paintings.mask.edit' })
    expect(editButtons).toHaveLength(1)
    expect(tiles[0]).toContainElement(editButtons[0])
    expect(tiles[1]).not.toContainElement(editButtons[0])

    fireEvent.click(editButtons[0])

    expect(mockPreviewClose).toHaveBeenCalledTimes(1)
    expect(onEditMask).toHaveBeenCalledTimes(1)
  })

  it('shows the active mask badge and clear action when a mask is applied', () => {
    state.files = [makeFile('a')]
    const onEditMask = vi.fn()
    const onClearMask = vi.fn()
    render(<PaintingImageGallery maskEditable hasMask onEditMask={onEditMask} onClearMask={onClearMask} />)

    expect(screen.getByLabelText('paintings.mask.active')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'paintings.mask.clear' }))

    expect(onClearMask).toHaveBeenCalledTimes(1)
    expect(mockPreviewClose).toHaveBeenCalledTimes(1)
  })
})
