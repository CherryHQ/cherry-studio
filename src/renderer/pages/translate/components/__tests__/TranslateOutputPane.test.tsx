import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { CodeStyleProvider } from '@renderer/components/CodeStyleProvider'
import { popup } from '@renderer/services/popup'
import { speechPlaybackService } from '@renderer/services/voice'

import TranslateOutputPane from '../TranslateOutputPane'

vi.mock('react-i18next', () => {
  const t = (key: string) => key
  return { initReactI18next: { type: '3rdParty', init: vi.fn() }, useTranslation: () => ({ t }) }
})

// The independently tested diagram preview is the heavy leaf; keep the real app pipeline.
vi.mock('@renderer/components/Preview/MermaidPreview', () => ({
  default: () => <div role="img" aria-label="Mermaid chart" />
}))

// The renderer-wide setup substitutes a text-echo StreamingMarkdown, which is
// exactly the regression guarded here — opt back into the real @cherrystudio/ui.
vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

const baseProps = () => ({
  translatedContent: '',
  enableMarkdown: false,
  translating: false,
  copied: false,
  onCopy: vi.fn(),
  onExportToNotes: vi.fn(),
  onScroll: vi.fn()
})

class ImmediateIntersectionObserver implements IntersectionObserver {
  readonly root = null
  readonly rootMargin = '0px'
  readonly scrollMargin = '0px'
  readonly thresholds = [0]

  constructor(private readonly callback: IntersectionObserverCallback) {}

  disconnect() {}

  observe(target: Element) {
    this.callback([{ isIntersecting: true, target } as IntersectionObserverEntry], this)
  }

  takeRecords(): IntersectionObserverEntry[] {
    return []
  }

  unobserve() {}
}

beforeAll(() => {
  vi.stubGlobal('IntersectionObserver', ImmediateIntersectionObserver)
})

afterAll(() => {
  vi.unstubAllGlobals()
})

describe('TranslateOutputPane', () => {
  it('keeps Thinking visible when the paced Markdown only contains a heading marker', async () => {
    const props = { ...baseProps(), translating: true, enableMarkdown: true }
    const view = render(<TranslateOutputPane {...props} translatedContent="# " />, { wrapper: CodeStyleProvider })
    expect(await screen.findByTestId('message-status-placeholder')).toBeInTheDocument()
    view.rerender(<TranslateOutputPane {...props} translatedContent="# Hello" />)
    expect(await screen.findByRole('heading', { name: 'Hello' })).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByTestId('message-status-placeholder')).toBeNull())
  })

  it.each([false, true])('dismisses Thinking for a text-free inline SVG (aria-hidden %s)', async (ariaHidden) => {
    const props = { ...baseProps(), translating: true, enableMarkdown: true }
    const view = render(<TranslateOutputPane {...props} />, { wrapper: CodeStyleProvider })
    expect(await screen.findByTestId('message-status-placeholder')).toBeInTheDocument()
    const attribute = ariaHidden ? ' aria-hidden="true"' : ''
    const svg = `<svg width="120" height="60"${attribute}><rect width="120" height="60" /></svg>\n`
    view.rerender(<TranslateOutputPane {...props} translatedContent={svg} />)
    await waitFor(() => expect(view.container.querySelector('[data-stream-text] svg rect')).toBeInTheDocument())
    if (ariaHidden)
      expect(view.container.querySelector('[data-stream-text] svg')).toHaveAttribute('aria-hidden', 'true')
    await waitFor(() => expect(screen.queryByTestId('message-status-placeholder')).toBeNull())
  })

  it('renders streamed output as formatted markdown, not the raw source', () => {
    const props = baseProps()
    props.enableMarkdown = true
    props.translating = true
    props.translatedContent = '## Streamed title\n\n**bold** pick:\n\n- one\n- two'

    const { container, rerender } = render(<TranslateOutputPane {...props} />, { wrapper: CodeStyleProvider })

    expect(screen.getByRole('heading', { name: 'Streamed title' })).toBeInTheDocument()
    // Streamdown renders bold as a marked span (data-streamdown="strong"), not a <strong> tag.
    expect(container.querySelector('[data-streamdown="strong"]')).toHaveTextContent('bold')
    expect(screen.getAllByRole('listitem')).toHaveLength(2)

    // A plain-text fallback would echo the markers verbatim.
    const output = container.querySelector('[data-ui="translate.output"]')
    expect(output?.textContent).not.toContain('##')
    expect(output?.textContent).not.toContain('**')

    // Later stream frames keep the formatted rendering.
    props.translatedContent += '\n- three'
    rerender(<TranslateOutputPane {...props} />)
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
  })

  it('keeps the raw source as plain text when markdown is disabled', () => {
    const props = baseProps()
    props.translatedContent = '**bold** pick'

    const { container } = render(<TranslateOutputPane {...props} />, { wrapper: CodeStyleProvider })

    expect(screen.getByText('**bold** pick')).toBeInTheDocument()
    expect(container.querySelector('.markdown')).toBeNull()
    expect(container.querySelector('[data-streamdown="strong"]')).toBeNull()
  })

  it('renders a fenced Mermaid translation as a diagram', async () => {
    const props = baseProps()
    props.enableMarkdown = true
    props.translatedContent = '```mermaid theme={null}\ngraph TB\n  A["Translated label"]\n```'

    render(<TranslateOutputPane {...props} />, { wrapper: CodeStyleProvider })

    expect(await screen.findByRole('img', { name: 'Mermaid chart' })).toBeInTheDocument()
    expect(screen.queryByText(/graph TB/)).not.toBeInTheDocument()
  })

  it('shows the processing indicator while waiting for output', async () => {
    const props = baseProps()
    props.translating = true

    render(<TranslateOutputPane {...props} />, { wrapper: CodeStyleProvider })

    expect(screen.queryByRole('status')).toBeNull()
    expect(await screen.findByText('stream.thinking')).toBeInTheDocument()
  })

  it('prevents saving a prefix while the last translation units are draining', () => {
    const props = baseProps()
    const view = render(<TranslateOutputPane {...props} translating translatedContent="partial" />)
    const save = screen.getByRole('button', { name: 'notes.save' })
    expect(save).toBeDisabled()
    fireEvent.click(save)
    expect(props.onExportToNotes).not.toHaveBeenCalled()
    view.rerender(<TranslateOutputPane {...props} translatedContent="partial and final" />)
    fireEvent.click(screen.getByRole('button', { name: 'notes.save' }))
    expect(props.onExportToNotes).toHaveBeenCalledOnce()
  })

  it('shows translated content length and an enabled copy button', () => {
    const props = baseProps()
    props.translatedContent = 'partial output'

    render(<TranslateOutputPane {...props} />, { wrapper: CodeStyleProvider })

    expect(screen.getByText('partial output')).toBeInTheDocument()
    expect(screen.getByText('14')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'common.copy' })).toBeEnabled()
  })

  it('calls onExportToNotes from the footer button', () => {
    const props = baseProps()
    props.translatedContent = 'translated output'

    render(<TranslateOutputPane {...props} />)

    fireEvent.click(screen.getByRole('button', { name: 'notes.save' }))

    expect(props.onExportToNotes).toHaveBeenCalledTimes(1)
  })

  it('plays only a completed, nonempty result after a manual click', async () => {
    const start = vi.spyOn(speechPlaybackService, 'start').mockResolvedValue({ status: 'started' })
    const props = { ...baseProps(), translatedContent: 'translated output', translating: true }
    const view = render(<TranslateOutputPane {...props} />)

    const readButton = screen.getByRole('button', { name: 'chat.message.read_aloud.label' })
    expect(readButton).toBeDisabled()
    expect(start).not.toHaveBeenCalled()

    view.rerender(<TranslateOutputPane {...props} translating={false} />)
    fireEvent.click(readButton)
    await waitFor(() =>
      expect(start).toHaveBeenCalledWith({
        text: 'translated output',
        trigger: 'manual',
        mode: 'document',
        confirmed: false,
        sourceLabel: 'document',
        sourceEntityId: 'translate-page-result',
        signal: expect.any(AbortSignal)
      })
    )
    start.mockRestore()
  })

  it('keeps the read control disabled for whitespace output', () => {
    render(<TranslateOutputPane {...baseProps()} translatedContent="   " />)
    expect(screen.getByRole('button', { name: 'chat.message.read_aloud.label' })).toBeDisabled()
  })

  it('cancels its request when translation restarts, changes content, or unmounts', async () => {
    const start = vi.spyOn(speechPlaybackService, 'start').mockResolvedValue({ status: 'started' })
    const props = { ...baseProps(), translatedContent: 'first result' }
    const view = render(<TranslateOutputPane {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'chat.message.read_aloud.label' }))
    const first = start.mock.calls.at(-1)![0].signal!
    expect(first.aborted).toBe(false)

    view.rerender(<TranslateOutputPane {...props} translating />)
    expect(first.aborted).toBe(true)
    view.rerender(<TranslateOutputPane {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'chat.message.read_aloud.label' }))
    const second = start.mock.calls.at(-1)![0].signal!
    expect(second.aborted).toBe(false)

    view.rerender(<TranslateOutputPane {...props} translatedContent="next result" />)
    expect(second.aborted).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'chat.message.read_aloud.label' }))
    const third = start.mock.calls.at(-1)![0].signal!
    view.unmount()
    expect(third.aborted).toBe(true)
    start.mockRestore()
  })

  it('does not confirm playback of a result replaced while the long-text dialog is open', async () => {
    const start = vi.spyOn(speechPlaybackService, 'start').mockResolvedValue({
      status: 'confirmation_required',
      normalizedLength: 5_001
    })
    let resolveConfirm: (confirmed: boolean) => void = () => undefined
    vi.mocked(popup.confirm).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveConfirm = resolve
        })
    )
    const view = render(<TranslateOutputPane {...baseProps()} translatedContent="old result" />)
    fireEvent.click(screen.getByRole('button', { name: 'chat.message.read_aloud.label' }))
    await waitFor(() => expect(popup.confirm).toHaveBeenCalled())
    view.rerender(<TranslateOutputPane {...baseProps()} translatedContent="new result" />)
    await act(async () => resolveConfirm(true))
    expect(start).toHaveBeenCalledTimes(1)
    start.mockRestore()
  })
})
