// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type * as DocxPreview from 'docx-preview'
import JSZip from 'jszip'
import type React from 'react'
import type { PropsWithChildren } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { previewTestDocument } from '../../../__tests__/previewTestDocument'
import { dispatchTouch } from '../../../__tests__/touchEvents'
import type { PreviewOptions } from '../../../types'

const mocks = vi.hoisted(() => {
  const createValidDocxBytes = () => {
    const bytes = new Uint8Array(22)
    new DataView(bytes.buffer).setUint32(0, 0x06054b50, true)
    return bytes
  }

  class MockIntersectionObserver {
    constructor() {}
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  }

  return {
    createValidDocxBytes,
    fsRead: vi.fn(),
    failDocument: vi.fn(),
    renderAsync: vi.fn(),
    options: undefined as PreviewOptions | undefined,
    MockIntersectionObserver
  }
})

vi.mock('docx-preview', () => ({
  renderAsync: mocks.renderAsync
}))

vi.mock('../../../previewContext', () => ({
  usePreviewHost: () => ({ failDocument: mocks.failDocument, options: mocks.options })
}))

vi.mock('@cherrystudio/ui', () => ({
  Button: ({ children, ...props }: PropsWithChildren<React.ComponentPropsWithoutRef<'button'>>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  Tooltip: ({ children }: PropsWithChildren<{ content: string }>) => <>{children}</>,
  EmptyState: ({ title, description }: { title?: string; description?: string }) => (
    <div data-testid="empty-state">
      <span>{title}</span>
      <span>{description}</span>
    </div>
  ),
  ScrollArea: ({
    children,
    viewportProps,
    ...props
  }: React.ComponentProps<'div'> & { viewportProps?: React.ComponentProps<'div'> }) => (
    <div {...props} {...viewportProps}>
      {children}
    </div>
  )
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

import WordFilePreview from '../WordFilePreview'

const filePath = '/tmp/documents/report.docx'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.options = undefined
  mocks.fsRead.mockResolvedValue(mocks.createValidDocxBytes())
  mocks.renderAsync.mockImplementation(async (_data: Uint8Array, body: HTMLElement) => {
    body.innerHTML = '<section>Page 1</section><section>Page 2</section>'
  })
  HTMLElement.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('IntersectionObserver', mocks.MockIntersectionObserver)
})

afterEach(() => {
  document.getSelection()?.removeAllRanges()
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('WordFilePreview', () => {
  it('samples font compatibility on refresh without reparsing for an options-only update', async () => {
    let document = previewTestDocument(22, 7, mocks.fsRead, 0)
    const content = () => <WordFilePreview sourceId={filePath} fileName="report.docx" document={document} />
    const view = render(content())
    await screen.findByText('Page 2')
    expect(mocks.renderAsync).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ normalizeSymbolBullets: false })
    )
    for (const [generation, normalizeSymbolBullets] of [
      [1, true],
      [2, false]
    ] as const) {
      mocks.options = { docx: { normalizeSymbolBullets } }
      view.rerender(content())
      await act(async () => {})
      expect(mocks.renderAsync).toHaveBeenCalledTimes(generation)
      document = previewTestDocument(22, 7, mocks.fsRead, generation)
      view.rerender(content())
      await waitFor(() => expect(mocks.renderAsync).toHaveBeenCalledTimes(generation + 1))
      expect(mocks.renderAsync).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ normalizeSymbolBullets })
      )
      await screen.findByText('Page 2')
    }
  })

  it('drops the grey mat docx-preview paints around the page', async () => {
    mocks.renderAsync.mockImplementationOnce(
      async (_data: Uint8Array, body: HTMLElement, _style: unknown, options: { className: string }) => {
        body.innerHTML = `<div class="${options.className}-wrapper"><section>Mat page</section></div>`
      }
    )
    render(
      <WordFilePreview
        sourceId={filePath}
        fileName="report.docx"
        document={previewTestDocument(22, 7, mocks.fsRead, 9)}
      />
    )
    await screen.findByText('Mat page')
    const wrapper = screen.getByTestId('docx-preview-content').querySelector<HTMLElement>('.docx-preview-wrapper')
    expect(wrapper?.style.background).toBe('transparent')
    expect(wrapper?.style.padding).toBe('0px')
  })

  it('shows the full content without a page count for a long DOCX with no page breaks', async () => {
    const zip = new JSZip()
    zip.file(
      '[Content_Types].xml',
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
    )
    zip.file(
      '_rels/.rels',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
    )
    const paragraphs = Array.from(
      { length: 60 },
      (_, index) =>
        `<w:p><w:pPr><w:spacing w:line="560" w:lineRule="exact"/></w:pPr><w:r><w:t>Paragraph ${index + 1}</w:t></w:r></w:p>`
    ).join('')
    zip.file(
      'word/document.xml',
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`
    )
    const bytes = await zip.generateAsync({ type: 'uint8array' })
    const { renderAsync } = await vi.importActual<typeof DocxPreview>('docx-preview')
    mocks.renderAsync.mockImplementationOnce(renderAsync)
    mocks.fsRead.mockResolvedValueOnce(bytes)
    const user = userEvent.setup()
    render(
      <WordFilePreview
        sourceId={filePath}
        fileName="report.docx"
        document={previewTestDocument(bytes.length, 7, mocks.fsRead)}
      />
    )

    expect(await screen.findByText('Paragraph 60')).toBeVisible()
    expect(screen.getByText('Paragraph 1')).toBeVisible()
    const zoomIn = screen.getByRole('button', { name: 'preview.zoom_in' })
    await waitFor(() => expect(zoomIn).toBeEnabled())
    expect(screen.queryByTestId('docx-preview-page-indicator')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'common.next' })).not.toBeInTheDocument()
    await user.click(zoomIn)
    expect(screen.getByText('110%')).toBeInTheDocument()
  })

  it('retains zoom, page and scroll on replacement and clamps a shorter document', async () => {
    const user = userEvent.setup()
    const view = (generation: number) => (
      <WordFilePreview
        sourceId={filePath}
        fileName="report.docx"
        document={previewTestDocument(22, 7, mocks.fsRead, generation)}
      />
    )
    const { rerender } = render(view(0))
    await screen.findByText('Page 2')
    await user.click(screen.getByRole('button', { name: 'preview.zoom_in' }))
    await user.click(screen.getByRole('button', { name: 'common.next' }))
    const region = screen.getByRole('region', { name: 'report.docx' })
    region.scrollTop = 450
    mocks.renderAsync.mockImplementation(async (_data: Uint8Array, body: HTMLElement) => {
      body.innerHTML = '<section>Updated page 1</section><section>Updated page 2</section>'
    })
    rerender(view(1))
    await screen.findByText('Updated page 2')
    expect(screen.getByText('110%')).toBeInTheDocument()
    expect(screen.getByText('2 / 2')).toBeInTheDocument()
    expect(region.scrollTop).toBe(450)
    mocks.renderAsync.mockImplementation(async (_data: Uint8Array, body: HTMLElement) => {
      body.innerHTML = '<section>Shortened document</section>'
    })
    rerender(view(2))
    await screen.findByText('Shortened document')
    expect(screen.queryByTestId('docx-preview-page-indicator')).not.toBeInTheDocument()
    expect(screen.getByText('110%')).toBeInTheDocument()

    mocks.renderAsync.mockImplementation(async (_data: Uint8Array, body: HTMLElement) => {
      body.innerHTML = '<section>Expanded page 1</section><section>Expanded page 2</section>'
    })
    rerender(view(3))
    await screen.findByText('Expanded page 2')
    expect(screen.getByTestId('docx-preview-page-indicator')).toHaveTextContent('1 / 2')
  })

  /** Puts a paragraph into the rendered body the way docx-preview would, and returns it for clicking. */
  function renderParagraph(text: string, attributes: Record<string, string>): HTMLParagraphElement {
    const bodyContainer = screen.getByTestId('docx-preview-content')
    const paragraph = document.createElement('p')
    for (const [name, value] of Object.entries(attributes)) paragraph.setAttribute(name, value)
    paragraph.appendChild(document.createTextNode(text))
    bodyContainer.appendChild(paragraph)
    return paragraph
  }

  function renderWithCapture(onSelectionReference?: (reference: unknown) => void) {
    return render(
      <WordFilePreview
        sourceId={filePath}
        fileName="report.docx"
        document={previewTestDocument(22, 7, mocks.fsRead, 0)}
        onSelection={onSelectionReference as never}
      />
    )
  }

  it('reports the clicked body paragraph as a reference and marks it as picked', async () => {
    const onSelectionReference = vi.fn()
    renderWithCapture(onSelectionReference)
    await waitFor(() => expect(mocks.renderAsync).toHaveBeenCalledTimes(1))
    const paragraph = renderParagraph('picked sentence', {
      'data-docx-part': 'body',
      'data-docx-index': '3',
      'data-para-id': '1A2B3C4D'
    })

    fireEvent.click(paragraph)

    expect(onSelectionReference).toHaveBeenLastCalledWith({
      sourceId: filePath,
      anchor: { format: 'docx', paragraph: 3, paraId: '1A2B3C4D' },
      excerpt: 'picked sentence',
      revision: JSON.stringify({ size: 22, mtimeMs: 7 })
    })
    expect(paragraph).toHaveAttribute('data-docx-picked', 'true')
    expect(screen.getByTestId('docx-preview-content')).toHaveAttribute('data-picker', 'true')
  })

  it('moves the pick to the next clicked paragraph and clears it when the same one is clicked again', async () => {
    const onSelectionReference = vi.fn()
    renderWithCapture(onSelectionReference)
    await waitFor(() => expect(mocks.renderAsync).toHaveBeenCalledTimes(1))
    const first = renderParagraph('first', { 'data-docx-part': 'body', 'data-docx-index': '0' })
    const second = renderParagraph('second', { 'data-docx-part': 'body', 'data-docx-index': '1' })

    fireEvent.click(first)
    fireEvent.click(second)
    expect(first).not.toHaveAttribute('data-docx-picked')
    expect(second).toHaveAttribute('data-docx-picked', 'true')
    expect(onSelectionReference).toHaveBeenLastCalledWith(expect.objectContaining({ excerpt: 'second' }))

    fireEvent.click(second)
    expect(second).not.toHaveAttribute('data-docx-picked')
    expect(onSelectionReference).toHaveBeenLastCalledWith(null)
  })

  it.each(['none', 'same', 'other'] as const)('keeps the %s paragraph pick when a text drag ends', async (pick) => {
    const user = userEvent.setup()
    const onSelectionReference = vi.fn()
    renderWithCapture(onSelectionReference)
    await screen.findByText('Page 2')
    const first = renderParagraph('first paragraph', { 'data-docx-part': 'body', 'data-docx-index': '0' })
    const second = renderParagraph('second paragraph', { 'data-docx-part': 'body', 'data-docx-index': '1' })
    const picked = pick === 'same' ? second : pick === 'other' ? first : null
    if (picked) await user.click(picked)
    onSelectionReference.mockClear()

    fireEvent.mouseDown(first, { clientX: 10, clientY: 10 })
    const range = document.createRange()
    range.setStart(first.firstChild!, 2)
    range.setEnd(second.firstChild!, 6)
    const selection = document.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    // Dispatch only the terminal click: a new pointer-down would collapse the drag's selection.
    fireEvent.click(second, { clientX: 40, clientY: 30 })

    expect(selection.toString()).toBe('rst paragraphsecond')
    expect(onSelectionReference).not.toHaveBeenCalled()
    for (const paragraph of [first, second]) {
      if (paragraph === picked) expect(paragraph).toHaveAttribute('data-docx-picked', 'true')
      else expect(paragraph).not.toHaveAttribute('data-docx-picked')
    }
  })

  it.each(['collapsed', 'outside'] as const)('allows a paragraph pick with a %s selection', async (kind) => {
    const onSelectionReference = vi.fn()
    renderWithCapture(onSelectionReference)
    await screen.findByText('Page 2')
    const paragraph = renderParagraph('pick this paragraph', { 'data-docx-part': 'body', 'data-docx-index': '3' })
    render(<p>Selected in another pane</p>)
    fireEvent.mouseDown(paragraph, { clientX: 10, clientY: 10 })
    const range = document.createRange()
    range.selectNodeContents(kind === 'outside' ? screen.getByText('Selected in another pane') : paragraph)
    if (kind === 'collapsed') range.collapse(true)
    document.getSelection()!.removeAllRanges()
    document.getSelection()!.addRange(range)

    fireEvent.click(paragraph, { clientX: 40, clientY: 30 })

    expect(paragraph).toHaveAttribute('data-docx-picked', 'true')
    expect(onSelectionReference).toHaveBeenLastCalledWith(
      expect.objectContaining({ anchor: { format: 'docx', paragraph: 3 }, excerpt: 'pick this paragraph' })
    )
  })

  it('allows a plain click to clear a pick before the browser collapses an existing text selection', async () => {
    const user = userEvent.setup()
    const onSelectionReference = vi.fn()
    renderWithCapture(onSelectionReference)
    await screen.findByText('Page 2')
    const paragraph = renderParagraph('picked paragraph', { 'data-docx-part': 'body', 'data-docx-index': '0' })
    await user.click(paragraph)
    const range = document.createRange()
    range.selectNodeContents(paragraph)
    document.getSelection()!.removeAllRanges()
    document.getSelection()!.addRange(range)

    fireEvent.mouseDown(paragraph, { clientX: 10, clientY: 10 })
    fireEvent.click(paragraph, { clientX: 10, clientY: 10 })

    expect(paragraph).not.toHaveAttribute('data-docx-picked')
    expect(onSelectionReference).toHaveBeenLastCalledWith(null)
  })

  it('suppresses link navigation without picking when a text drag ends on a link', async () => {
    const onSelectionReference = vi.fn()
    renderWithCapture(onSelectionReference)
    await screen.findByText('Page 2')
    const paragraph = renderParagraph('see ', { 'data-docx-part': 'body', 'data-docx-index': '0' })
    const link = document.createElement('a')
    link.href = 'https://example.com'
    link.textContent = 'reference'
    paragraph.append(link)
    fireEvent.mouseDown(link, { clientX: 10, clientY: 10 })
    const range = document.createRange()
    range.selectNodeContents(link)
    document.getSelection()!.removeAllRanges()
    document.getSelection()!.addRange(range)

    expect(fireEvent.click(link, { clientX: 40, clientY: 10 })).toBe(false)
    expect(document.getSelection()!.toString()).toBe('reference')
    expect(paragraph).not.toHaveAttribute('data-docx-picked')
    expect(onSelectionReference).not.toHaveBeenCalled()
  })

  it('reports null for a paragraph the docx-preview patch left unnumbered', async () => {
    const onSelectionReference = vi.fn()
    renderWithCapture(onSelectionReference)
    await waitFor(() => expect(mocks.renderAsync).toHaveBeenCalledTimes(1))
    const paragraph = renderParagraph('text box paragraph', { 'data-docx-part': 'body' })

    fireEvent.click(paragraph)

    expect(onSelectionReference).toHaveBeenLastCalledWith(null)
    expect(paragraph).not.toHaveAttribute('data-docx-picked')
  })

  it('does not mark an empty paragraph as picked and reports null', async () => {
    const onSelectionReference = vi.fn()
    renderWithCapture(onSelectionReference)
    await waitFor(() => expect(mocks.renderAsync).toHaveBeenCalledTimes(1))
    const picked = renderParagraph('picked sentence', { 'data-docx-part': 'body', 'data-docx-index': '3' })
    fireEvent.click(picked)
    expect(picked).toHaveAttribute('data-docx-picked', 'true')

    const empty = renderParagraph('', { 'data-docx-part': 'body', 'data-docx-index': '12' })
    fireEvent.click(empty)

    expect(onSelectionReference).toHaveBeenLastCalledWith(null)
    expect(empty).not.toHaveAttribute('data-docx-picked')
    expect(picked).not.toHaveAttribute('data-docx-picked')
  })

  it('prevents a hyperlink from navigating when the click is a pick', async () => {
    const onSelectionReference = vi.fn()
    renderWithCapture(onSelectionReference)
    await waitFor(() => expect(mocks.renderAsync).toHaveBeenCalledTimes(1))
    const paragraph = renderParagraph('see ', { 'data-docx-part': 'body', 'data-docx-index': '5' })
    const link = document.createElement('a')
    link.href = 'https://example.com/'
    link.textContent = 'ref'
    paragraph.appendChild(link)

    let observed: boolean | undefined
    // jsdom logs "Not implemented: navigation" for an unprevented <a href> click, so observe
    // defaultPrevented at document and cancel it ourselves before jsdom gets there.
    const observe = (event: Event) => {
      observed = event.defaultPrevented
      event.preventDefault()
    }
    document.addEventListener('click', observe)
    try {
      fireEvent.click(link)
    } finally {
      document.removeEventListener('click', observe)
    }

    expect(observed).toBe(true)
    expect(onSelectionReference).toHaveBeenLastCalledWith(
      expect.objectContaining({ excerpt: expect.stringContaining('ref') })
    )

    cleanup()
    renderWithCapture(undefined)
    await waitFor(() => expect(mocks.renderAsync).toHaveBeenCalledTimes(2))
    const plainParagraph = renderParagraph('see ', { 'data-docx-part': 'body', 'data-docx-index': '5' })
    const plainLink = document.createElement('a')
    plainLink.href = 'https://example.com/'
    plainLink.textContent = 'ref'
    plainParagraph.appendChild(plainLink)

    document.addEventListener('click', observe)
    try {
      fireEvent.click(plainLink)
    } finally {
      document.removeEventListener('click', observe)
    }

    expect(observed).toBe(false)
  })

  it('neither marks the body nor reacts to clicks when the host is not capturing', async () => {
    renderWithCapture(undefined)
    await waitFor(() => expect(mocks.renderAsync).toHaveBeenCalledTimes(1))
    const paragraph = renderParagraph('plain reading', { 'data-docx-part': 'body', 'data-docx-index': '0' })

    fireEvent.click(paragraph)

    expect(screen.getByTestId('docx-preview-content')).not.toHaveAttribute('data-picker')
    expect(paragraph).not.toHaveAttribute('data-docx-picked')
  })

  it('drops the picked marker when the host stops capturing', async () => {
    const onSelectionReference = vi.fn()
    const view = renderWithCapture(onSelectionReference)
    await waitFor(() => expect(mocks.renderAsync).toHaveBeenCalledTimes(1))
    const paragraph = renderParagraph('picked', { 'data-docx-part': 'body', 'data-docx-index': '0' })
    fireEvent.click(paragraph)
    expect(paragraph).toHaveAttribute('data-docx-picked', 'true')

    view.rerender(
      <WordFilePreview
        sourceId={filePath}
        fileName="report.docx"
        document={previewTestDocument(22, 7, mocks.fsRead, 0)}
      />
    )

    expect(paragraph).not.toHaveAttribute('data-docx-picked')
    expect(screen.getByTestId('docx-preview-content')).not.toHaveAttribute('data-picker')
  })

  it('keeps zoom controls without displaying a page count for continuous DOCX content', async () => {
    mocks.renderAsync.mockImplementationOnce(async (_data: Uint8Array, body: HTMLElement) => {
      body.innerHTML = '<section><p>Continuous document content</p></section>'
    })
    render(
      <WordFilePreview
        sourceId={filePath}
        fileName="report.docx"
        document={previewTestDocument(22, 1, mocks.fsRead, 0)}
      />
    )

    expect(await screen.findByText('Continuous document content')).toBeVisible()
    expect(screen.queryByTestId('docx-preview-page-indicator')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'common.previous' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'common.next' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'preview.zoom_in' }))
    expect(screen.getByTestId('docx-preview-zoom-value')).toHaveTextContent('110%')
  })

  it('paginates a continuous section into multiple pages by rendered flow', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (this instanceof HTMLParagraphElement) return 400
        return 0
      }
    })
    try {
      mocks.renderAsync.mockImplementationOnce(async (_data: Uint8Array, body: HTMLElement) => {
        body.innerHTML =
          '<section style="min-height:800pt;padding-top:50pt;padding-bottom:50pt">' +
          '<article><p>Flow para 1</p><p>Flow para 2</p><p>Flow para 3</p></article>' +
          '</section>'
      })
      render(
        <WordFilePreview
          sourceId={filePath}
          fileName="report.docx"
          document={previewTestDocument(22, 1, mocks.fsRead, 0)}
        />
      )

      expect(await screen.findByText('Flow para 3')).toBeVisible()
      expect(screen.getByText('Flow para 1')).toBeVisible()
      // 3 x 400px blocks over a ~933px usable page split 2 + 1.
      await waitFor(() => expect(screen.getByTestId('docx-preview-page-indicator')).toHaveTextContent('1 / 2'))

      const scrolledToPageIds: string[] = []
      vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function (this: HTMLElement) {
        scrolledToPageIds.push(this.id)
      })
      fireEvent.click(screen.getByRole('button', { name: 'common.next' }))
      await waitFor(() => expect(screen.getByTestId('docx-preview-page-indicator')).toHaveTextContent('2 / 2'))
      // Navigation must scroll the generated second page into view, not just
      // update the indicator.
      expect(scrolledToPageIds).toContain('docx-preview-page-2')

      fireEvent.click(screen.getByRole('button', { name: 'preview.zoom_in' }))
      expect(screen.getByTestId('docx-preview-zoom-value')).toHaveTextContent('110%')
    } finally {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', descriptor)
    }
  })

  it('paginates a real continuous DOCX from docx-preview when layout is measurable', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (this instanceof HTMLParagraphElement) return 400
        return 0
      }
    })
    try {
      const zip = new JSZip()
      zip.file(
        '[Content_Types].xml',
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
      )
      zip.file(
        '_rels/.rels',
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
      )
      const paragraphs = Array.from(
        { length: 60 },
        (_, index) =>
          `<w:p><w:pPr><w:spacing w:line="560" w:lineRule="exact"/></w:pPr><w:r><w:t>Paragraph ${index + 1}</w:t></w:r></w:p>`
      ).join('')
      zip.file(
        'word/document.xml',
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`
      )
      const bytes = await zip.generateAsync({ type: 'uint8array' })
      const { renderAsync } = await vi.importActual<typeof DocxPreview>('docx-preview')
      mocks.renderAsync.mockImplementationOnce(renderAsync)
      mocks.fsRead.mockResolvedValueOnce(bytes)
      render(
        <WordFilePreview
          sourceId={filePath}
          fileName="report.docx"
          document={previewTestDocument(bytes.length, 7, mocks.fsRead)}
        />
      )

      // The real renderer emits one continuous section; with measurable
      // layout the preview paginates it instead of hiding the page count.
      expect(await screen.findByText('Paragraph 60', undefined, { timeout: 5000 })).toBeVisible()
      await waitFor(() => expect(screen.getByTestId('docx-preview-page-indicator').textContent).toMatch(/^1 \/ \d+$/), {
        timeout: 5000
      })
      const match = /^1 \/ (\d+)$/.exec(screen.getByTestId('docx-preview-page-indicator').textContent ?? '')
      expect(match).not.toBeNull()
      const total = Number(match?.[1])
      expect(total).toBeGreaterThan(1)
      const pages = screen.getByTestId('docx-preview-content').querySelectorAll('.docx-preview-page')
      expect(pages).toHaveLength(total)
      expect(pages[pages.length - 1].textContent).toContain('Paragraph 60')

      const scrolledToPageIds: string[] = []
      vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function (this: HTMLElement) {
        scrolledToPageIds.push(this.id)
      })
      fireEvent.click(screen.getByRole('button', { name: 'common.next' }))
      await waitFor(() => expect(screen.getByTestId('docx-preview-page-indicator')).toHaveTextContent(`2 / ${total}`), {
        timeout: 5000
      })
      expect(scrolledToPageIds).toContain('docx-preview-page-2')
    } finally {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', descriptor)
    }
  })

  it('omits the first-page header variant from flow pages beyond the first', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (this instanceof HTMLParagraphElement) return 400
        return 0
      }
    })
    try {
      const zip = new JSZip()
      zip.file(
        '[Content_Types].xml',
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
      )
      zip.file(
        '_rels/.rels',
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
      )
      zip.file(
        'word/_rels/document.xml.rels',
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rIdH1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>' +
          '<Relationship Id="rIdH2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header2.xml"/>' +
          '</Relationships>'
      )
      zip.file(
        'word/header1.xml',
        '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>First header</w:t></w:r></w:p></w:hdr>'
      )
      zip.file(
        'word/header2.xml',
        '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Default header</w:t></w:r></w:p></w:hdr>'
      )
      const paragraphs = ['Header para 1', 'Header para 2', 'Header para 3']
        .map((text, index) => {
          const keepLines = index === 0 ? '<w:keepLines/>' : ''
          return `<w:p><w:pPr>${keepLines}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`
        })
        .join('')
      zip.file(
        'word/document.xml',
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>' +
          paragraphs +
          '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/><w:titlePg/><w:headerReference w:type="first" r:id="rIdH1"/><w:headerReference w:type="default" r:id="rIdH2"/></w:sectPr>' +
          '</w:body></w:document>'
      )
      const bytes = await zip.generateAsync({ type: 'uint8array' })
      const { renderAsync } = await vi.importActual<typeof DocxPreview>('docx-preview')
      mocks.renderAsync.mockImplementationOnce(renderAsync)
      mocks.fsRead.mockResolvedValueOnce(bytes)
      render(
        <WordFilePreview
          sourceId={filePath}
          fileName="report.docx"
          document={previewTestDocument(bytes.length, 7, mocks.fsRead)}
        />
      )

      expect(await screen.findByText('Header para 3')).toBeVisible()
      await waitFor(() => expect(screen.getByTestId('docx-preview-page-indicator')).toHaveTextContent('1 / 2'))
      const pages = screen.getByTestId('docx-preview-content').querySelectorAll('.docx-preview-page')
      expect(pages).toHaveLength(2)
      // The renderer tags the selected variant; flow pagination repeats it
      // only on the first page, where the first-page header belongs.
      const firstHeader = pages[0].querySelector<HTMLElement>('header')
      expect(firstHeader?.textContent).toContain('First header')
      expect(firstHeader?.dataset.docxHfVariant).toBe('first')
      expect(pages[1].querySelector('header')).toBeNull()
      // w:keepLines reaches the DOM as a marker the paginator can honour.
      expect(pages[0].querySelector('[data-docx-keep-lines="true"]')).not.toBeNull()
    } finally {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', descriptor)
    }
  })

  it('loads and renders DOCX pages', async () => {
    render(
      <WordFilePreview
        sourceId={filePath}
        fileName="report.docx"
        document={previewTestDocument(22, 1, mocks.fsRead, 0)}
      />
    )

    expect(screen.getByRole('status')).toHaveTextContent('file_preview.loading')
    await waitFor(() => expect(mocks.renderAsync).toHaveBeenCalledTimes(1))

    expect(mocks.renderAsync).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      expect.any(HTMLElement),
      expect.any(HTMLElement),
      expect.objectContaining({
        breakPages: true,
        renderHeaders: true,
        renderFooters: true,
        renderAltChunks: false,
        useBase64URL: true
      })
    )

    await waitFor(() => expect(screen.getByTestId('docx-preview-page-indicator')).toHaveTextContent('1 / 2'))

    fireEvent.click(screen.getByRole('button', { name: 'common.next' }))
    await waitFor(() => expect(screen.getByTestId('docx-preview-page-indicator')).toHaveTextContent('2 / 2'))

    fireEvent.click(screen.getByRole('button', { name: 'preview.zoom_in' }))
    expect(screen.getByTestId('docx-preview-zoom-value')).toHaveTextContent('110%')
    expect(screen.getByTestId('docx-preview-content')).toHaveAttribute('data-zoom', '1.1')
  })

  it('pinch-zooms the document within its zoom bounds', async () => {
    render(
      <WordFilePreview
        sourceId={filePath}
        fileName="report.docx"
        document={previewTestDocument(22, 1, mocks.fsRead, 0)}
      />
    )
    await waitFor(() => expect(screen.getByTestId('docx-preview-page-indicator')).toHaveTextContent('1 / 2'))
    const region = screen.getByRole('region', { name: 'report.docx' })
    const content = screen.getByTestId('docx-preview-content')

    dispatchTouch(region, 'touchstart', [
      [0, 0],
      [100, 0]
    ])
    const pinch = dispatchTouch(region, 'touchmove', [
      [0, 0],
      [150, 0]
    ])
    await waitFor(() => expect(content).toHaveAttribute('data-zoom', '1.5'))
    expect(pinch.defaultPrevented).toBe(true)

    dispatchTouch(region, 'touchmove', [
      [0, 0],
      [600, 0]
    ])
    await waitFor(() => expect(content).toHaveAttribute('data-zoom', '2'))
    expect(screen.getByTestId('docx-preview-zoom-value')).toHaveTextContent('200%')
  })

  it('keeps the same long-document content beneath the fingers when centered pages zoom and reach the limit', async () => {
    renderWithCapture()
    await waitFor(() => expect(screen.getByTestId('docx-preview-page-indicator')).toHaveTextContent('1 / 2'))
    const region = screen.getByRole('region', { name: 'report.docx' })
    const content = screen.getByTestId('docx-preview-content')
    region.scrollTop = 10000
    // jsdom has no layout; provide the geometry of a centered 1000px document in a 1200px viewport.
    vi.spyOn(content, 'getBoundingClientRect').mockImplementation(() => {
      const scale = Number(content.style.zoom)
      return DOMRect.fromRect({
        x: 50 + Math.max(0, (1200 - 1000 * scale) / 2) - region.scrollLeft,
        y: 70 - region.scrollTop,
        width: 1000 * scale,
        height: 30000 * scale
      })
    })
    const contentUnderFingers = () => {
      const rect = content.getBoundingClientRect()
      const scale = Number(content.style.zoom)
      return [(950 - rect.left) / scale, (270 - rect.top) / scale]
    }
    expect(contentUnderFingers()).toEqual([800, 10200])
    dispatchTouch(region, 'touchstart', [
      [900, 270],
      [1000, 270]
    ])
    act(() => {
      dispatchTouch(region, 'touchmove', [
        [850, 270],
        [1050, 270]
      ])
    })
    expect(content).toHaveAttribute('data-zoom', '2')
    expect(contentUnderFingers()).toEqual([800, 10200])
    act(() => {
      dispatchTouch(region, 'touchmove', [
        [550, 270],
        [1350, 270]
      ])
    })
    expect(content).toHaveAttribute('data-zoom', '2')
    expect(contentUnderFingers()).toEqual([800, 10200])
  })

  it('sanitizes unsafe hyperlinks rendered by docx-preview', async () => {
    mocks.renderAsync.mockImplementationOnce(async (_data: Uint8Array, body: HTMLElement) => {
      body.innerHTML =
        '<section><a href="javascript:alert(1)">unsafe</a><a href="https://example.com">safe</a></section>'
    })

    render(
      <WordFilePreview
        sourceId={filePath}
        fileName="report.docx"
        document={previewTestDocument(22, 1, mocks.fsRead, 0)}
      />
    )

    const unsafeLink = await screen.findByText('unsafe')
    expect(unsafeLink).not.toHaveAttribute('href')
    expect(unsafeLink).toHaveAttribute('rel', 'noopener noreferrer')
    expect(screen.getByText('safe')).toHaveAttribute('href', 'https://example.com')
  })

  it('contains read failures inside the preview and reports the cause to the host', async () => {
    const error = new Error('corrupt docx')
    mocks.fsRead.mockRejectedValueOnce(error)

    render(
      <WordFilePreview
        sourceId={filePath}
        fileName="report.docx"
        document={previewTestDocument(22, 1, mocks.fsRead, 0)}
      />
    )

    expect(await screen.findByRole('alert')).toHaveTextContent('file_preview.load_error.title')
    expect(screen.getByRole('alert')).toHaveTextContent('file_preview.load_error.description')
    expect(mocks.failDocument).toHaveBeenCalledWith(error)
  })

  it('reloads the file when refreshKey changes', async () => {
    const view = render(
      <WordFilePreview
        sourceId={filePath}
        fileName="report.docx"
        document={previewTestDocument(22, 1, mocks.fsRead, 0)}
      />
    )
    await waitFor(() => expect(mocks.fsRead).toHaveBeenCalledTimes(1))

    view.rerender(
      <WordFilePreview
        sourceId={filePath}
        fileName="report.docx"
        document={previewTestDocument(22, 1, mocks.fsRead, 1)}
      />
    )

    await waitFor(() => expect(mocks.fsRead).toHaveBeenCalledTimes(2))
  })
})
