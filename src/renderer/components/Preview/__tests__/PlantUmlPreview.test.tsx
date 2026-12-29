import { act, cleanup, render, screen } from '@testing-library/react'
import i18n from 'i18next'
import { Activity } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { buildInlineErrorDetailRequest, type InlineErrorDetailInput } from '@renderer/services/AppErrorDetailService'
import type { PlantUmlRenderResponse } from '@renderer/workers/plantUml.worker'
import { projectAppErrorContext } from '@shared/utils/appErrorSnapshot'

import PlantUmlPreview from '../PlantUmlPreview'
import { usePreviewImageReady } from '../usePreviewImageReady'

const mocks = vi.hoisted(() => ({ detailInput: vi.fn() }))

vi.mock('@renderer/components/ErrorDetailAction', () => ({
  ErrorDetailAction: (input: InlineErrorDetailInput) => {
    mocks.detailInput(input)
    return null
  }
}))

vi.mock('@renderer/components/ActionTools', () => ({
  useImageTools: () => ({ pan: vi.fn(), zoom: vi.fn(), copy: vi.fn(), download: vi.fn(), dialog: vi.fn() })
}))

class FakeWorker {
  static current: FakeWorker | undefined
  onmessage: ((event: MessageEvent<PlantUmlRenderResponse>) => void) | null = null
  onerror: ((event: ErrorEvent) => void) | null = null
  postMessage() {}
  terminate() {
    FakeWorker.current = undefined
  }
  constructor() {
    FakeWorker.current = this
  }
}

const source = '@startuml\nAlice -> Bob\n@enduml'
const nextSource = '@startuml\nBob -> Carol\n@enduml'
const svg = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 80">${body}</svg>`
const getHost = (container: HTMLElement) => container.querySelector<HTMLDivElement>('.plantuml-preview')!
const advance = (ms = 300) => act(() => vi.advanceTimersByTimeAsync(ms))
const reply = (data: PlantUmlRenderResponse) =>
  act(async () => {
    FakeWorker.current?.onmessage?.(new MessageEvent('message', { data }))
  })

describe('PlantUmlPreview', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('Worker', FakeWorker)
  })

  afterEach(async () => {
    cleanup()
    await act(async () => {})
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('shows the local SVG without attaching elements that automatically load external resources', async () => {
    const { container } = render(<PlantUmlPreview>{source}</PlantUmlPreview>)
    await advance()
    await reply({
      svgs: [
        svg(
          '<text>Alice to Bob</text><image href="https://example.invalid/image.png"/><style>@import "https://example.invalid/diagram.css";</style>'
        )
      ]
    })

    const diagram = getHost(container).shadowRoot?.querySelector('svg')
    expect(diagram).toHaveTextContent('Alice to Bob')
    expect(diagram?.querySelector('image, style')).toBeNull()
  })

  it('reports image readiness through onImageReadyChange', async () => {
    const onImageReadyChange = vi.fn()
    const { rerender } = render(<PlantUmlPreview onImageReadyChange={onImageReadyChange}>{source}</PlantUmlPreview>)
    expect(onImageReadyChange).toHaveBeenLastCalledWith(false)

    await advance()
    await reply({ svgs: [svg('<text>Alice to Bob</text>')] })
    expect(onImageReadyChange).toHaveBeenLastCalledWith(true)

    rerender(<PlantUmlPreview onImageReadyChange={onImageReadyChange}>{nextSource}</PlantUmlPreview>)
    expect(onImageReadyChange).toHaveBeenLastCalledWith(false)

    await advance()
    await reply({ error: 'Cannot include diagram' })
    expect(onImageReadyChange).toHaveBeenLastCalledWith(false)
  })

  it.each([undefined, '', '   '])('does not report ready when the engine supplies no SVG: %j', async (missingSvg) => {
    const onImageReadyChange = vi.fn()
    const { container } = render(<PlantUmlPreview onImageReadyChange={onImageReadyChange}>{source}</PlantUmlPreview>)
    await advance()
    await reply({ svgs: missingSvg === undefined ? [] : [missingSvg] })
    expect(getHost(container).shadowRoot?.querySelector('svg')).toBeFalsy()
    expect(onImageReadyChange).not.toHaveBeenCalledWith(true)
    expect(screen.getByText(i18n.t('preview.render.failed'))).toBeInTheDocument()
  })

  it('keeps the attached diagram and render job stable across preview layout switches', async () => {
    const PreviewHost = ({ layout }: { layout: 'special' | 'split' | 'source' }) => {
      const mounted = layout !== 'source'
      const { onImageReadyChange, previewImageReady } = usePreviewImageReady(
        JSON.stringify(['plantuml', source, false, mounted]),
        true
      )
      return (
        <div data-ready={String(previewImageReady)}>
          {mounted && <PlantUmlPreview onImageReadyChange={onImageReadyChange}>{source}</PlantUmlPreview>}
        </div>
      )
    }
    const { container, rerender } = render(<PreviewHost layout="special" />)
    await advance()
    await reply({ svgs: [svg('<text>Preserved</text>')] })
    const attached = getHost(container).shadowRoot?.querySelector('svg')
    const worker = FakeWorker.current
    expect(attached).toBeTruthy()
    rerender(<PreviewHost layout="split" />)
    expect(getHost(container).shadowRoot?.querySelector('svg')).toBe(attached)
    expect(container.firstElementChild).toHaveAttribute('data-ready', 'true')
    await advance()
    expect(FakeWorker.current).toBe(worker)
    expect(getHost(container).shadowRoot?.querySelector('svg')).toBe(attached)
    rerender(<PreviewHost layout="source" />)
    rerender(<PreviewHost layout="special" />)
    expect(container.firstElementChild).toHaveAttribute('data-ready', 'false')
    expect(getHost(container).shadowRoot?.querySelector('svg')).toBeFalsy()
  })

  it('preserves the rendered diagram background when mounting the preview', async () => {
    const { container } = render(<PlantUmlPreview>{source}</PlantUmlPreview>)
    await advance()
    await reply({
      svgs: [svg('<text fill="#FFF">Alice to Bob</text>').replace('<svg ', '<svg style="background:#000000;" ')]
    })

    const diagram = getHost(container).shadowRoot?.querySelector('svg')
    expect(diagram?.style.backgroundColor).toBe('rgb(0, 0, 0)')
    expect(diagram?.querySelector('text')).toHaveAttribute('fill', '#FFF')
  })

  it('reports a source that cannot render with the localized title and keeps the PlantUML reason for Details', async () => {
    render(<PlantUmlPreview>{source}</PlantUmlPreview>)
    await advance()
    await reply({ error: 'Cannot include diagram', line: 2 })

    expect(screen.getByText(i18n.t('preview.render.failed'))).toBeInTheDocument()
    expect(screen.queryByText('2: Cannot include diagram')).not.toBeInTheDocument()
  })

  // Messages from the pinned @plantuml/mcp-js 0.2.4 engine.
  it.each([
    {
      response: { error: 'cannot include https://wiki.corp.example/PRIVATE_MARKER/common.puml', line: 2 },
      shown: '2: cannot include https://wiki.corp.example/PRIVATE_MARKER/common.puml',
      reported: '2: PlantUML could not render the diagram'
    },
    {
      response: { error: 'Syntax Error? (Assumed diagram type: sequence)', line: 3 },
      shown: '3: Syntax Error? (Assumed diagram type: sequence)',
      reported: '3: Syntax Error? (Assumed diagram type: sequence)'
    }
  ])('shows the engine reason in Details and reports it without the diagram source: $shown', async (example) => {
    render(<PlantUmlPreview>{source}</PlantUmlPreview>)
    await advance()
    await reply(example.response)

    const request = buildInlineErrorDetailRequest(mocks.detailInput.mock.lastCall?.[0])
    expect(request.error?.message).toBe(example.shown)
    for (const view of ['export', 'upload'] as const) {
      const report = projectAppErrorContext(request.context, view)
      expect(report.message).toBe(example.reported)
      expect(JSON.stringify(report)).not.toContain('PRIVATE_MARKER')
    }
  })

  it('lets the user page through every page of a multi-page diagram', async () => {
    const { container } = render(<PlantUmlPreview>{source}</PlantUmlPreview>)
    await advance()
    await reply({ svgs: [svg('<text>First page</text>'), svg('<text>Second page</text>')] })

    expect(screen.getByText('第 1 页，共 2 页')).toBeInTheDocument()
    expect(getHost(container).shadowRoot?.querySelector('svg')).toHaveTextContent('First page')

    await act(async () => {
      screen.getByRole('button', { name: '下一页' }).click()
    })
    expect(screen.getByText('第 2 页，共 2 页')).toBeInTheDocument()
    expect(getHost(container).shadowRoot?.querySelector('svg')).toHaveTextContent('Second page')

    await act(async () => {
      screen.getByRole('button', { name: '上一页' }).click()
    })
    expect(screen.getByText('第 1 页，共 2 页')).toBeInTheDocument()
    expect(getHost(container).shadowRoot?.querySelector('svg')).toHaveTextContent('First page')
  })

  it('shows no pager for a single-page diagram', async () => {
    render(<PlantUmlPreview>{source}</PlantUmlPreview>)
    await advance()
    await reply({ svgs: [svg('<text>Only page</text>')] })

    expect(screen.queryByText(/第 \d+ 页/)).toBeNull()
  })

  it.each([nextSource, ''])('discards the obsolete result when the source changes to %j', async (next) => {
    const { container, rerender } = render(<PlantUmlPreview>{source}</PlantUmlPreview>)
    await advance()
    const obsoleteReply = FakeWorker.current?.onmessage

    rerender(<PlantUmlPreview>{next}</PlantUmlPreview>)
    await act(async () =>
      obsoleteReply?.(new MessageEvent('message', { data: { svgs: [svg('<text>Obsolete</text>')] } }))
    )
    expect(getHost(container).shadowRoot?.querySelector('svg')).toBeFalsy()

    if (next) {
      await advance()
      await reply({ svgs: [svg('<text>Bob to Carol</text>')] })
      expect(getHost(container).shadowRoot?.querySelector('svg')).toHaveTextContent('Bob to Carol')
    }
  })

  it('does not write a late SVG after leaving the preview', async () => {
    const { container, unmount } = render(<PlantUmlPreview>{source}</PlantUmlPreview>)
    await advance()
    const obsoleteReply = FakeWorker.current?.onmessage
    const host = getHost(container)
    unmount()

    await act(async () =>
      obsoleteReply?.(new MessageEvent('message', { data: { svgs: [svg('<text>Obsolete</text>')] } }))
    )
    expect(host.shadowRoot?.querySelector('svg')).toBeFalsy()
  })

  it('renders again after Activity hides a pending job and ignores its late result', async () => {
    const { container, rerender } = render(
      <Activity mode="visible">
        <PlantUmlPreview>{source}</PlantUmlPreview>
      </Activity>
    )
    await advance()
    const obsoleteReply = FakeWorker.current?.onmessage

    rerender(
      <Activity mode="hidden">
        <PlantUmlPreview>{source}</PlantUmlPreview>
      </Activity>
    )
    await act(async () =>
      obsoleteReply?.(new MessageEvent('message', { data: { svgs: [svg('<text>Obsolete</text>')] } }))
    )
    expect(Boolean(getHost(container).shadowRoot?.querySelector('svg'))).toBe(false)

    rerender(
      <Activity mode="visible">
        <PlantUmlPreview>{source}</PlantUmlPreview>
      </Activity>
    )
    await advance()
    await reply({ svgs: [svg('<text>Current diagram</text>')] })
    await act(async () =>
      obsoleteReply?.(new MessageEvent('message', { data: { svgs: [svg('<text>Obsolete</text>')] } }))
    )

    expect(getHost(container).shadowRoot?.querySelector('svg')).toHaveTextContent('Current diagram')
    expect(getHost(container).shadowRoot?.textContent).not.toContain('Obsolete')
  })

  it('releases a timed-out worker so the next diagram can render', async () => {
    const { container, rerender } = render(<PlantUmlPreview>{source}</PlantUmlPreview>)
    await advance()
    const timedOutWorker = FakeWorker.current

    await advance(10_000)
    expect(FakeWorker.current).toBeUndefined()

    rerender(<PlantUmlPreview>{nextSource}</PlantUmlPreview>)
    await advance()
    expect(FakeWorker.current).not.toBe(timedOutWorker)
    await reply({ svgs: [svg('<text>Bob to Carol</text>')] })
    expect(getHost(container).shadowRoot?.querySelector('svg')).toHaveTextContent('Bob to Carol')
  })

  it('re-renders on the reused worker after Activity hide and show', async () => {
    const { rerender } = render(
      <Activity mode="visible">
        <PlantUmlPreview>{source}</PlantUmlPreview>
      </Activity>
    )
    await advance()
    const firstWorker = FakeWorker.current
    await reply({ error: 'cannot include <C4/C4_Context>', line: 2 })
    expect(screen.getByText(i18n.t('preview.render.failed'))).toBeInTheDocument()

    rerender(
      <Activity mode="hidden">
        <PlantUmlPreview>{source}</PlantUmlPreview>
      </Activity>
    )
    rerender(
      <Activity mode="visible">
        <PlantUmlPreview>{source}</PlantUmlPreview>
      </Activity>
    )
    await advance()
    expect(FakeWorker.current).toBe(firstWorker)
    await reply({ error: 'cannot include <C4/C4_Context>', line: 2 })
    expect(screen.getByText(i18n.t('preview.render.failed'))).toBeInTheDocument()
  })
})
