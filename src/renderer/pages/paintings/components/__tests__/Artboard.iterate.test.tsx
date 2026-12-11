import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUI from '@cherrystudio/ui'
import type { FileMetadata } from '@renderer/types/file'

vi.mock('@cherrystudio/ui', async () => {
  const actual = await vi.importActual<typeof CherryStudioUI>('@cherrystudio/ui')
  return {
    ...actual,
    Tooltip: ({ children }: { children: ReactNode }) => children
  }
})

vi.mock('@renderer/components/ImageViewer', () => ({
  default: (props: Record<string, unknown>) => {
    const { src } = props as { src?: string }
    return <img data-testid="artboard-image-transform" src={src} alt="" />
  }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModels: () => ({ models: [] })
}))

vi.mock('../../utils/computeImageNaturalSize', () => ({
  computeImageNaturalSize: vi.fn()
}))

vi.mock('../PaintingImageSkeleton', () => ({
  default: () => <div data-testid="painting-image-skeleton" />
}))

vi.mock('../../hooks/usePaintingSizeInfo', () => ({
  usePaintingSizeInfo: () => ({ ratio: 1, sizeLabel: '1024×1024' })
}))

const { default: Artboard } = await import('../Artboard')

const makeFile = (id: string): FileMetadata => ({
  id,
  name: `${id}.png`,
  origin_name: `${id}.png`,
  path: `/tmp/${id}.png`,
  size: 100,
  ext: '.png',
  type: 'image',
  created_at: '2026-01-01T00:00:00.000Z',
  count: 1
})

describe('Artboard iterate action (#25593)', () => {
  it('offers a one-click iterate action for the displayed output', () => {
    const onIterateAsInput = vi.fn()
    render(
      <Artboard
        painting={{
          id: 'p1',
          providerId: 'openai',
          mode: 'generate',
          prompt: 'a cat',
          files: [makeFile('out-1')]
        }}
        isLoading={false}
        onIterateAsInput={onIterateAsInput}
      />
    )
    const button = screen.getByRole('button', { name: 'paintings.iterate_as_input' })
    fireEvent.click(button)
    expect(onIterateAsInput).toHaveBeenCalledTimes(1)
    expect(onIterateAsInput).toHaveBeenCalledWith(expect.objectContaining({ id: 'out-1' }))
  })

  it('hides the iterate action while generating or without an output', () => {
    const onIterateAsInput = vi.fn()
    const { rerender } = render(
      <Artboard
        painting={{
          id: 'p1',
          providerId: 'openai',
          mode: 'generate',
          prompt: 'a cat',
          files: [makeFile('out-1')]
        }}
        isLoading={true}
        onIterateAsInput={onIterateAsInput}
      />
    )
    expect(screen.queryByRole('button', { name: 'paintings.iterate_as_input' })).not.toBeInTheDocument()
    rerender(
      <Artboard
        painting={{ id: 'p1', providerId: 'openai', mode: 'generate', prompt: 'a cat', files: [] }}
        isLoading={false}
        onIterateAsInput={onIterateAsInput}
      />
    )
    expect(screen.queryByRole('button', { name: 'paintings.iterate_as_input' })).not.toBeInTheDocument()
  })

  it('hides the iterate action for SVG outputs that cannot be sent as image input', () => {
    const svgContent = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')
    ;(window as unknown as { api: unknown }).api = {
      ipcApi: {
        request: async (route: string) => {
          if (route !== 'file.read') throw new Error(`Unexpected request: ${route}`)
          return { ok: true, data: { content: svgContent, mime: 'image/svg+xml' } }
        }
      }
    }
    const onIterateAsInput = vi.fn()
    render(
      <Artboard
        painting={{
          id: 'p1',
          providerId: 'openai',
          mode: 'generate',
          prompt: 'a cat',
          files: [{ ...makeFile('out-svg'), ext: '.svg', name: 'out-svg.svg', origin_name: 'out-svg.svg' }]
        }}
        isLoading={false}
        onIterateAsInput={onIterateAsInput}
      />
    )
    expect(screen.queryByRole('button', { name: 'paintings.iterate_as_input' })).not.toBeInTheDocument()
  })
})
