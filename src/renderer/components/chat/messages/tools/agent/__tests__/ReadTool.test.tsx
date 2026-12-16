import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))
vi.mock('@renderer/components/CodeViewer', () => ({
  default: ({ value }: { value: string }) => <pre>{value}</pre>
}))
vi.mock('../../shared/GenericTools', () => ({
  SkeletonValue: ({ value }: { value: ReactNode }) => <>{value}</>,
  TruncatedIndicator: () => null
}))

vi.mock('../../ToolHeader', () => ({
  default: () => <div />
}))

import { ReadTool } from '../ReadTool'

const image = {
  type: 'image',
  source: {
    type: 'base64',
    media_type: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='
  }
}

function Harness({ output, hasError = false }: { output?: unknown; hasError?: boolean }) {
  const presentation = ReadTool({ output: output as never, hasError })
  return (
    <>
      {presentation.header}
      {presentation.renderBody?.()}
    </>
  )
}

describe('ReadTool', () => {
  it('previews native base64 image results from a saved session message', () => {
    const savedOutput = JSON.parse(JSON.stringify([image]))
    render(<Harness output={savedOutput} />)

    expect(screen.getByRole('img', { name: 'message.tools.sections.output' })).toHaveAttribute(
      'src',
      `data:image/png;base64,${image.source.data}`
    )
  })

  it('previews the SDK Read image output shape', () => {
    render(
      <Harness
        output={{
          type: 'image',
          file: { base64: image.source.data, type: 'image/png', originalSize: 70 }
        }}
      />
    )

    expect(screen.getByRole('img', { name: 'message.tools.sections.output' })).toHaveAttribute(
      'src',
      `data:image/png;base64,${image.source.data}`
    )
  })

  it('shows image previews alongside text in a mixed native result', async () => {
    render(
      <Harness output={[{ type: 'text', text: 'Image details' }, image, { type: 'text', text: 'Additional notes' }]} />
    )

    expect(await screen.findByText('Image detailsAdditional notes')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'message.tools.sections.output' })).toBeInTheDocument()
  })

  it('keeps ordinary text results readable without an image preview', async () => {
    render(<Harness output={[{ type: 'text', text: 'Plain text result' }]} />)

    expect(await screen.findByText('Plain text result')).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })

  it('extracts nested ACP content text blocks for Read results', async () => {
    render(<Harness output={[{ type: 'content', content: { type: 'text', text: 'const x = 1\nconst y = 2' } }]} />)

    expect(await screen.findByText(/const x = 1\s+const y = 2/)).toBeInTheDocument()
  })

  it('keeps error results readable without rendering image content', async () => {
    render(
      <Harness
        hasError
        output={{
          isError: true,
          content: [{ type: 'text', text: 'Unable to read the requested file' }]
        }}
      />
    )

    expect(await screen.findByText('Unable to read the requested file')).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })
})

describe('ReadTool image payload boundaries', () => {
  it.each(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])(
    'accepts the supported native MIME type %s',
    (mimeType) => {
      render(<Harness output={[{ ...image, source: { ...image.source, media_type: mimeType } }]} />)

      expect(screen.getByRole('img')).toHaveAttribute('src', `data:${mimeType};base64,${image.source.data}`)
    }
  )

  it.each(['image/svg+xml', 'text/html', 'application/pdf'])(
    'does not render an image for unsupported MIME type %s',
    (mimeType) => {
      render(<Harness output={[{ ...image, source: { ...image.source, media_type: mimeType } }]} />)

      expect(screen.queryByRole('img')).not.toBeInTheDocument()
    }
  )

  it.each([
    { data: '', media_type: 'image/png' },
    { data: { value: 'not-a-string' }, media_type: 'image/png' },
    { data: image.source.data, media_type: 42 }
  ])('does not render malformed native image fields %#', (fields) => {
    render(<Harness output={[{ type: 'image', source: { type: 'base64', ...fields } }]} />)

    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })

  it('suppresses image previews when a native result is marked as an error', async () => {
    render(<Harness hasError output={[{ type: 'text', text: 'Read failed' }, image]} />)

    expect(await screen.findByText('Read failed')).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })
})
