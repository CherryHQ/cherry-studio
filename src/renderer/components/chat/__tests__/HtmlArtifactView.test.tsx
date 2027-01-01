import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ButtonHTMLAttributes, ReactNode, Ref, RefObject } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ImageUtils from '@renderer/utils/image'
import { captureScrollableIframeAsDataUrl, ImageCaptureEvent } from '@renderer/utils/image'

import { HtmlArtifactPopupHost } from '../HtmlArtifactPopupHost'
import { HtmlArtifactView } from '../HtmlArtifactView'
import { ScrollOwnershipProvider } from '../messages/list/ScrollOwnershipContext'

const mocks = vi.hoisted(() => ({
  createTempFile: vi.fn(),
  resizeObserverCallbacks: [] as ResizeObserverCallback[],
  CodeViewer: vi.fn(({ value }) => <pre data-testid="code-viewer">{value}</pre>),
  HtmlPreviewFrame: vi.fn(
    ({ title, iframeRef }: { html: string; title: string; iframeRef?: Ref<HTMLIFrameElement> }) => (
      <iframe ref={iframeRef} data-testid="html-preview-frame" title={title} sandbox="" />
    )
  ),
  HtmlArtifactsPopup: vi.fn(
    ({
      open,
      html,
      onSave,
      renderPreview,
      onClose
    }: {
      open: boolean
      html: string
      onSave?: (html: string) => void
      renderPreview?: (iframeRef: RefObject<HTMLIFrameElement | null>) => ReactNode
      onClose: () => void
    }) =>
      open ? (
        <div data-testid="html-artifacts-popup">
          {renderPreview?.({ current: null })}
          {onSave ? (
            <button
              type="button"
              data-testid="html-artifacts-popup-save"
              onClick={() => onSave('<script>updated()</script>')}>
              Save
            </button>
          ) : null}
          <span data-testid="html-artifacts-popup-html">{html}</span>
          <button type="button" data-testid="html-artifacts-popup-close" onClick={onClose}>
            Close
          </button>
        </div>
      ) : null
  ),
  ipcRequest: vi.fn(),
  loggerError: vi.fn(),
  save: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  write: vi.fn()
}))

vi.mock('@renderer/ipc', async (importOriginal) => ({
  ...(await importOriginal()),
  ipcApi: { request: mocks.ipcRequest }
}))

vi.mock('@cherrystudio/ui', () => ({
  Button: ({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  Tooltip: ({ children }: { children: ReactNode }) => children
}))

vi.mock('@renderer/components/CodeViewer', () => ({ default: mocks.CodeViewer }))
vi.mock('lucide-react', async (importOriginal) => ({
  ...(await importOriginal()),
  Check: () => <span role="img" aria-label="Copied" />
}))
vi.mock('@renderer/components/CodeBlockView/HtmlArtifactsPopup', () => ({ default: mocks.HtmlArtifactsPopup }))
vi.mock('@renderer/components/CodeBlockView/HtmlPreviewFrame', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    default: mocks.HtmlPreviewFrame
  }
})
vi.mock('@renderer/utils/image', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageUtils>()),
  captureScrollableIframeAsDataUrl: vi.fn()
}))
vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ error: mocks.loggerError })
  }
}))
vi.mock('@renderer/services/toast', () => ({
  toast: {
    error: mocks.toastError,
    success: mocks.toastSuccess
  }
}))
vi.mock('@renderer/utils/error', () => ({
  formatErrorMessageWithPrefix: vi.fn((error, prefix) => `${prefix}: ${(error as Error).message}`)
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

function renderWithScrollRuntime(
  children: ReactNode,
  {
    notifyWheelIntent,
    scrollByWheel
  }: {
    notifyWheelIntent?: (deltaY: number) => void
    scrollByWheel?: (deltaY: number) => boolean
  } = {}
) {
  const scrollContainerRef = { current: null as HTMLElement | null }
  return render(
    <div
      ref={(element) => {
        scrollContainerRef.current = element
      }}>
      <ScrollOwnershipProvider
        scrollContainerRef={scrollContainerRef}
        notifyWheelIntent={notifyWheelIntent}
        scrollByWheel={scrollByWheel}>
        {children}
      </ScrollOwnershipProvider>
    </div>
  )
}

describe('HtmlArtifactView', () => {
  const originalInnerHeight = window.innerHeight
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')

  beforeEach(() => {
    vi.clearAllMocks()
    MockUsePreferenceUtils.resetMocks()
    MockUsePreferenceUtils.setPreferenceValue('chat.code.html_artifact.default_view', 'preview')
    mocks.resizeObserverCallbacks = []
    mocks.createTempFile.mockResolvedValue('/tmp/artifacts-preview.html')
    mocks.ipcRequest.mockResolvedValue(undefined)
    mocks.save.mockResolvedValue('/tmp/Preview.html')
    mocks.write.mockResolvedValue(undefined)
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 })
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        file: {
          createTempFile: mocks.createTempFile,
          save: mocks.save,
          write: mocks.write
        }
      }
    })
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          mocks.resizeObserverCallbacks.push(callback)
        }
        observe() {}
        disconnect() {}
      }
    )
  })

  afterEach(() => {
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight })
    if (originalClipboard) {
      Object.defineProperty(navigator, 'clipboard', originalClipboard)
    } else {
      Reflect.deleteProperty(navigator, 'clipboard')
    }
    vi.unstubAllGlobals()
  })

  const createPreviewContentHeightController = () => {
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    const body = iframe.contentDocument?.body
    if (!body) throw new Error('Expected iframe body')

    body.style.margin = '0'
    const content = body.ownerDocument.createElement('main')
    body.replaceChildren(content)

    let contentHeight = 0
    const surface = screen.getByTestId('html-artifact-surface')
    const zoomLayer = screen.getByTestId('adaptive-html-zoom-layer')
    const getZoomScale = () => Number.parseFloat(zoomLayer.style.transform.match(/scale\(([^)]+)\)/)?.[1] ?? '1')
    Object.defineProperty(iframe, 'clientHeight', {
      configurable: true,
      get: () => (Number.parseFloat(surface.style.height) || 0) / getZoomScale()
    })
    Object.defineProperty(body, 'scrollHeight', {
      configurable: true,
      get: () => contentHeight
    })
    Object.defineProperty(body.ownerDocument.documentElement, 'scrollHeight', {
      configurable: true,
      get: () => Math.max(contentHeight, iframe.clientHeight)
    })
    vi.spyOn(content, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          bottom: contentHeight,
          height: contentHeight,
          width: 100
        }) as DOMRect
    )

    return (height: number) => {
      contentHeight = height
      fireEvent.load(iframe)
      mocks.resizeObserverCallbacks.forEach((callback) => callback([], {} as ResizeObserver))
    }
  }

  it.each([
    { html: '<p>Static</p>', kind: 'document', isStreaming: false },
    { html: '<script>run()</script>', kind: 'document', isStreaming: false },
    { html: '<p>Partial', kind: 'fragment', isStreaming: true }
  ] as const)('starts and remounts $html as source without preview', (props) => {
    MockUsePreferenceUtils.setPreferenceValue('chat.code.html_artifact.default_view', 'code')
    const view = render(<HtmlArtifactView {...props} title="Preview" />)
    const checkSource = () => {
      expect(screen.getByTestId('code-viewer').textContent).toBe(props.html)
      expect(screen.queryByTestId('html-preview-frame')).toBeNull()
      expect(screen.queryByTestId('interactive-html-webview')).toBeNull()
      expect(screen.queryByTestId('html-artifact-consent-card')).toBeNull()
    }
    checkSource()
    if (!props.isStreaming) {
      fireEvent.click(screen.getByRole('button', { name: 'html_artifacts.preview' }))
      expect(
        screen.getByTestId(props.html.includes('script') ? 'html-artifact-consent-card' : 'html-preview-frame')
      ).toBeInTheDocument()
      expect(screen.queryByTestId('interactive-html-webview')).toBeNull()
    }
    view.unmount()
    render(<HtmlArtifactView {...props} title="Preview" />)
    checkSource()
  })

  it('copies and maximizes source without approving a script on close', async () => {
    const user = userEvent.setup()
    const html = ' <script>run()</script> '
    render(<HtmlArtifactView title="Preview" html={html} />)
    await user.click(screen.getByRole('button', { name: 'code_block.copy.source' }))
    expect(await navigator.clipboard.readText()).toBe(html)
    await user.click(screen.getByRole('button', { name: 'html_artifacts.code' }))
    await user.click(screen.getByRole('button', { name: 'common.maximize' }))
    await user.click(await screen.findByTestId('html-artifacts-popup-close'))
    await user.click(screen.getByRole('button', { name: 'html_artifacts.preview' }))
    expect(screen.getByTestId('html-artifact-consent-card')).toBeInTheDocument()
    expect(screen.queryByTestId('interactive-html-webview')).toBeNull()
  })

  it('omits the live iframe with a static placeholder when restricted rasterization fails', async () => {
    vi.mocked(captureScrollableIframeAsDataUrl).mockImplementationOnce(async (_ref, options) => {
      options?.onRestrictedRejection?.('nested-frame-or-shadow-root')
      return undefined
    })
    render(<HtmlArtifactView html="<main>Page</main>" title="Preview" />)
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    const event = new ImageCaptureEvent()
    screen.getByTestId('adaptive-html-preview').dispatchEvent(event)
    expect(event.preparations).toHaveLength(1)
    const restore = await event.preparations[0]
    expect(captureScrollableIframeAsDataUrl).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ restrictToLocalResources: true })
    )
    expect(iframe.style.display).toBe('none')
    expect(iframe).toHaveAttribute('data-html-artifact', '')
    expect(screen.getByTestId('html-artifact-capture-omitted')).toHaveTextContent(
      'html_artifacts.capture.omitted_placeholder'
    )
    expect(event.warnings).toEqual(['html_artifacts.capture.partial_export_warning'])
    await restore()
    expect(iframe.style.display).toBe('')
    expect(iframe).not.toHaveAttribute('data-html-artifact')
    expect(screen.queryByTestId('html-artifact-capture-omitted')).toBeNull()
  })

  it('keeps ordinary message report text visible while omitting a fragment with a nested srcdoc iframe', async () => {
    vi.mocked(captureScrollableIframeAsDataUrl).mockImplementationOnce(async (_ref, options) => {
      options?.onRestrictedRejection?.('nested-frame-or-shadow-root')
      return undefined
    })
    render(
      <div data-testid="message-capture-root">
        <p>Quarterly report summary</p>
        <HtmlArtifactView
          html='<div><p>Embedded note</p><iframe srcdoc="<p>Nested card</p>"></iframe></div>'
          title="Report Card"
          kind="fragment"
        />
      </div>
    )
    const root = screen.getByTestId('message-capture-root')
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    const event = new ImageCaptureEvent()
    for (const element of [root, ...root.querySelectorAll('[data-image-capture-content]')]) {
      element.dispatchEvent(event)
    }
    expect(event.preparations).toHaveLength(1)
    const restore = await event.preparations[0]
    expect(screen.getByText('Quarterly report summary')).toBeVisible()
    expect(iframe.style.display).toBe('none')
    expect(iframe).toHaveAttribute('data-html-artifact', '')
    expect(screen.getByTestId('html-artifact-capture-omitted')).toHaveTextContent(
      'html_artifacts.capture.omitted_placeholder'
    )
    expect(event.warnings).toEqual(['html_artifacts.capture.partial_export_warning'])
    await restore()
    expect(iframe.style.display).toBe('')
    expect(iframe).not.toHaveAttribute('data-html-artifact')
    expect(screen.queryByTestId('html-artifact-capture-omitted')).toBeNull()
  })

  it('preserves inert ordinary report text when a standalone rejected fragment contains a nested srcdoc iframe', async () => {
    vi.mocked(captureScrollableIframeAsDataUrl).mockImplementationOnce(async (_ref, options) => {
      options?.onRestrictedRejection?.('nested-frame-or-shadow-root')
      return undefined
    })
    render(
      <HtmlArtifactView
        html='<div><p>Quarterly report summary</p><iframe srcdoc="<p>Card</p>"></iframe></div>'
        title="Report Card"
        kind="fragment"
      />
    )
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    const frameDocument = iframe.contentDocument
    if (!frameDocument) throw new Error('Expected iframe document')

    frameDocument.body.innerHTML = `
      <div>
        <style>.secret { color: red; }</style>
        <script>window.secretScript = true</script>
        <noscript>No script fallback</noscript>
        <template><p>Template secret</p></template>
        <h1>Q4 Report</h1>
        <p>Quarterly report summary with <strong>18% growth</strong>.<br>Second line</p>
        <table>
          <tr><th>Metric</th><th>Value</th></tr>
          <tr><td>Revenue</td><td>$1.2M</td></tr>
        </table>
        <p>&lt;img src="https://example.invalid/leak.png" onerror="alert(1)"&gt;</p>
        <p hidden>Hidden attribute note</p>
        <p aria-hidden="true">Aria hidden note</p>
        <p style="display: none">Display none note</p>
        <p style="visibility: hidden">Visibility hidden note</p>
        <svg><text>SVG text</text></svg>
        <div id="shadow-host">Shadow light text</div>
        <iframe srcdoc="<p>Card</p>">Nested iframe fallback</iframe>
      </div>
    `
    const shadowHost = frameDocument.querySelector('#shadow-host')
    if (shadowHost?.attachShadow) {
      shadowHost.attachShadow({ mode: 'open' }).innerHTML = '<p>Shadow secret</p>'
    }
    const nestedIframe = frameDocument.querySelector('iframe')
    if (nestedIframe?.contentDocument?.body) {
      nestedIframe.contentDocument.body.innerHTML = '<p>Card</p>'
    }

    const event = new ImageCaptureEvent()
    screen.getByTestId('adaptive-html-preview').dispatchEvent(event)
    expect(event.preparations).toHaveLength(1)
    const restore = await event.preparations[0]

    expect(iframe.style.display).toBe('none')
    expect(iframe).toHaveAttribute('data-html-artifact', '')

    const omittedContainer = screen.getByTestId('html-artifact-capture-omitted')
    expect(omittedContainer).toBeInTheDocument()
    expect(screen.getByTestId('html-artifact-capture-omitted-notice')).toHaveTextContent(
      'html_artifacts.capture.omitted_placeholder'
    )

    const fallbackText = screen.getByTestId('html-artifact-capture-fallback-text')
    expect(fallbackText.textContent).toContain('Q4 Report')
    expect(fallbackText.textContent).toContain('Quarterly report summary with 18% growth.')
    expect(fallbackText.textContent).toContain('Second line')
    expect(fallbackText.textContent).toContain('Metric\tValue')
    expect(fallbackText.textContent).toContain('Revenue\t$1.2M')
    expect(fallbackText.textContent).toContain('<img src="https://example.invalid/leak.png" onerror="alert(1)">')
    expect(omittedContainer.querySelector('img, iframe, script, style, svg')).toBeNull()

    for (const excluded of [
      'Card',
      'Nested iframe fallback',
      'Shadow secret',
      'Shadow light text',
      'secretScript',
      'color: red',
      'No script fallback',
      'Template secret',
      'Hidden attribute note',
      'Aria hidden note',
      'Display none note',
      'Visibility hidden note',
      'SVG text'
    ]) {
      expect(fallbackText.textContent).not.toContain(excluded)
    }

    expect(event.warnings).toEqual(['html_artifacts.capture.partial_export_warning'])

    await restore()
    expect(iframe.style.display).toBe('')
    expect(iframe).not.toHaveAttribute('data-html-artifact')
    expect(screen.queryByTestId('html-artifact-capture-omitted')).toBeNull()
    expect(screen.queryByTestId('html-artifact-capture-fallback-text')).toBeNull()
  })

  it('rejects with generic capture failure without omission placeholder when capture fails without a restricted rejection reason', async () => {
    vi.mocked(captureScrollableIframeAsDataUrl).mockResolvedValueOnce(undefined)
    render(<HtmlArtifactView html="<div><p>Quarterly report summary</p></div>" title="Report Card" kind="fragment" />)
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    if (iframe.contentDocument?.body) {
      iframe.contentDocument.body.innerHTML = '<div><p>Quarterly report summary</p></div>'
    }

    const event = new ImageCaptureEvent()
    screen.getByTestId('adaptive-html-preview').dispatchEvent(event)
    expect(event.preparations).toHaveLength(1)

    await expect(event.preparations[0]).rejects.toThrow('html_artifacts.capture.failed')
    expect(screen.queryByTestId('html-artifact-capture-omitted')).toBeNull()
    expect(screen.queryByTestId('html-artifact-capture-fallback-text')).toBeNull()
    expect(event.warnings).toEqual([])
    expect(iframe.style.display).toBe('')
    expect(iframe).not.toHaveAttribute('data-html-artifact')
  })

  it('caps inert fallback text length and surfaces warning on remote pseudo-element rejection', async () => {
    vi.mocked(captureScrollableIframeAsDataUrl).mockImplementationOnce(async (_ref, options) => {
      options?.onRestrictedRejection?.('remote-pseudo-element')
      return undefined
    })
    render(<HtmlArtifactView html="<p>Long report</p>" title="Long Report" kind="fragment" />)
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    if (iframe.contentDocument?.body) {
      iframe.contentDocument.body.innerHTML = `<p>${'A'.repeat(8100)}</p>`
    }

    const event = new ImageCaptureEvent()
    screen.getByTestId('adaptive-html-preview').dispatchEvent(event)
    const restore = await event.preparations[0]

    const fallback = screen.getByTestId('html-artifact-capture-fallback-text')
    expect(fallback.textContent).toHaveLength(8001)
    expect(fallback.textContent?.endsWith('…')).toBe(true)
    expect(event.warnings).toEqual(['html_artifacts.capture.partial_export_warning'])

    await restore()
    expect(screen.queryByTestId('html-artifact-capture-omitted')).toBeNull()
  })

  it('restores the iframe after a successful snapshot preparation', async () => {
    vi.mocked(captureScrollableIframeAsDataUrl).mockResolvedValueOnce('data:image/png;base64,AAAA')
    render(<HtmlArtifactView html="<main>Page</main>" title="Preview" />)
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    const event = new ImageCaptureEvent()
    screen.getByTestId('adaptive-html-preview').dispatchEvent(event)
    const restore = await event.preparations[0]
    expect(iframe.style.display).toBe('none')
    expect(iframe.nextElementSibling?.tagName).toBe('IMG')
    await restore()
    expect(iframe.style.display).toBe('')
    expect(iframe.nextElementSibling).toBeNull()
  })

  it('keeps a hidden preview out of source-view image export', async () => {
    // Export prepares every marked descendant before the outer visibility filter, so a preview left
    // mounted behind the source view would abort the whole capture with its restricted-iframe failure.
    const user = userEvent.setup()
    render(
      <HtmlArtifactView
        html='<iframe src="https://example.invalid/x" height="450"></iframe>'
        title="Preview"
        kind="fragment"
      />
    )
    await user.click(screen.getByRole('button', { name: 'html_artifacts.code' }))

    const preview = screen.getByTestId('adaptive-html-preview')
    expect(preview).not.toHaveAttribute('data-image-capture-content')

    const event = new ImageCaptureEvent()
    preview.dispatchEvent(event)
    expect(event.preparations).toHaveLength(0)
    expect(captureScrollableIframeAsDataUrl).not.toHaveBeenCalled()
  })

  it('offsets the full snapshot to the scrolled viewport inside the existing zoom layer', async () => {
    vi.mocked(captureScrollableIframeAsDataUrl).mockResolvedValueOnce('data:image/png;base64,AAAA')
    render(<HtmlArtifactView html="<main>Page</main>" title="Preview" />)
    fireEvent.click(screen.getByRole('button', { name: 'preview.zoom_in' }))
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    Object.defineProperty(iframe.contentWindow, 'scrollX', { configurable: true, value: 40 })
    Object.defineProperty(iframe.contentWindow, 'scrollY', { configurable: true, value: 400 })
    Object.defineProperty(iframe.contentDocument!.documentElement, 'scrollWidth', { configurable: true, value: 1200 })
    const event = new ImageCaptureEvent()
    screen.getByTestId('adaptive-html-preview').dispatchEvent(event)
    const restore = await event.preparations[0]
    const snapshot = iframe.nextElementSibling as HTMLImageElement
    expect(snapshot.style.width).toBe('1200px')
    expect(snapshot.style.maxWidth).toBe('none')
    expect(snapshot.style.transform).toBe('translate(-40px, -400px)')
    expect(screen.getByTestId('adaptive-html-zoom-layer').style.transform).toBe('scale(1.1)')
    await restore()
    expect(iframe.nextElementSibling).toBeNull()
    expect(iframe.contentWindow!.scrollY).toBe(400)
  })

  it('restores iframe outer and inner scroll positions when display:none resets them during inline capture', async () => {
    vi.mocked(captureScrollableIframeAsDataUrl).mockResolvedValueOnce('data:image/png;base64,AAAA')
    render(
      <HtmlArtifactView
        html='<div id="table-wrap" style="height:100px;overflow-y:auto"><div style="height:400px">rows</div></div>'
        title="Report"
      />
    )
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    const frameWindow = iframe.contentWindow!
    const frameDoc = iframe.contentDocument!
    frameDoc.body.innerHTML =
      '<div id="table-wrap" style="height:100px;overflow-y:auto"><div style="height:400px">rows</div></div>'
    let winScrollX = 12
    let winScrollY = 40
    Object.defineProperty(frameWindow, 'scrollX', { configurable: true, get: () => winScrollX })
    Object.defineProperty(frameWindow, 'scrollY', { configurable: true, get: () => winScrollY })
    Object.defineProperty(frameWindow, 'scrollTo', {
      configurable: true,
      value: (options: ScrollToOptions | number, y?: number) => {
        if (typeof options === 'object') {
          winScrollX = options.left ?? winScrollX
          winScrollY = options.top ?? winScrollY
        } else {
          winScrollX = options
          winScrollY = y ?? winScrollY
        }
      }
    })
    const tableWrap = frameDoc.querySelector<HTMLElement>('#table-wrap')!
    tableWrap.scrollLeft = 15
    tableWrap.scrollTop = 89

    const event = new ImageCaptureEvent()
    screen.getByTestId('adaptive-html-preview').dispatchEvent(event)
    const restore = await event.preparations[0]
    expect(iframe.style.display).toBe('none')

    // Simulate Chromium resetting iframe viewport and inner scroll positions after display:none.
    winScrollX = 0
    winScrollY = 0
    tableWrap.scrollLeft = 0
    tableWrap.scrollTop = 0

    await restore()
    expect(iframe.style.display).toBe('')
    expect(frameWindow.scrollX).toBe(12)
    expect(frameWindow.scrollY).toBe(40)
    expect(tableWrap.scrollLeft).toBe(15)
    expect(tableWrap.scrollTop).toBe(89)
  })

  it('switches directly between HTML and code in the message surface', () => {
    render(<HtmlArtifactView html="<h1>Hello</h1>" title="Preview" />)

    const preview = screen.getByTestId('html-preview-frame')
    fireEvent.click(screen.getByRole('button', { name: 'html_artifacts.code' }))
    expect(screen.getByTestId('code-viewer')).toHaveTextContent('<h1>Hello</h1>')
    expect(screen.getByTestId('html-preview-frame')).toBe(preview)
    fireEvent.click(screen.getByRole('button', { name: 'html_artifacts.preview' }))
    expect(screen.getByTestId('html-preview-frame')).toBe(preview)
  })

  it('shows an artifact card before mounting HTML with scripts', () => {
    const html = '<script>window.parent.api.file.write("/tmp/example", "unsafe")</script>'

    render(<HtmlArtifactView html={html} title="Preview" />)

    const consentCard = screen.getByTestId('html-artifact-consent-card')

    expect(consentCard.tagName).toBe('BUTTON')
    expect(consentCard).toHaveAccessibleName('html_artifacts.interactive_preview.action')

    expect(screen.queryByTestId('html-artifact-surface')).not.toBeInTheDocument()
    expect(screen.queryByTestId('html-preview-frame')).not.toBeInTheDocument()
    expect(screen.queryByTestId('interactive-html-webview')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'common.maximize' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'html_artifacts.interactive_preview.action' }))

    expect(screen.getByTestId('interactive-html-webview')).toHaveAttribute('partition', 'html-artifact-preview')
    expect(screen.queryByTestId('html-artifact-consent-card')).not.toBeInTheDocument()
  })

  it('opens approved interactive HTML in the existing artifacts popup', async () => {
    const html = '<script>document.body.textContent = "interactive"</script>'

    render(<HtmlArtifactView html={html} title="Preview" />)

    expect(screen.queryByRole('button', { name: 'common.maximize' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'html_artifacts.interactive_preview.action' }))
    const inlineWebview = screen.getByTestId('interactive-html-webview')

    fireEvent.click(screen.getByRole('button', { name: 'common.maximize' }))

    expect(await screen.findByTestId('html-artifacts-popup')).toBeInTheDocument()
    expect(screen.queryByTestId('html-artifact-surface')).not.toBeInTheDocument()
    expect(screen.getByTestId('interactive-html-webview')).not.toBe(inlineWebview)
    expect(mocks.HtmlArtifactsPopup).toHaveBeenLastCalledWith(
      expect.objectContaining({
        canCapturePreview: false,
        editable: false,
        html,
        open: true,
        title: 'Preview'
      }),
      undefined
    )

    fireEvent.click(screen.getByTestId('html-artifacts-popup-close'))

    expect(screen.queryByTestId('html-artifacts-popup')).not.toBeInTheDocument()
    expect(screen.getByTestId('html-artifact-surface')).toBeInTheDocument()
    expect(screen.getByTestId('interactive-html-webview')).toBeInTheDocument()
  })

  it('maximizes an interactive fragment into the webview popup regardless of kind', async () => {
    // Regression lock for the content-only outlet tier: a kind-based guard would route an
    // active fragment back to the script-less frame in the maximize popup (pre-R2 behavior).
    const html = '<div><script>fragmentWidget()</script></div>'

    render(<HtmlArtifactView html={html} title="Preview" kind="fragment" />)

    // Inline (non-consented) surface stays script-less for a fragment...
    expect(screen.getByTestId('html-preview-frame')).toBeInTheDocument()
    expect(screen.queryByTestId('interactive-html-webview')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'common.maximize' }))

    // ...but the maximize popup (the explicit viewing action) opens the webview tier.
    expect(await screen.findByTestId('html-artifacts-popup')).toBeInTheDocument()
    expect(screen.getByTestId('interactive-html-webview')).toBeInTheDocument()
    expect(mocks.HtmlArtifactsPopup).toHaveBeenLastCalledWith(
      expect.objectContaining({
        canCapturePreview: false,
        html,
        open: true,
        title: 'Preview'
      }),
      undefined
    )
  })

  it('opens static HTML in the existing artifacts popup with a restricted iframe', async () => {
    const html = '<main><style>h1 { color: red; }</style><h1>Hello</h1></main>'
    const onSave = vi.fn()

    render(<HtmlArtifactView html={html} title="Preview" onSave={onSave} editable />)

    fireEvent.click(screen.getByRole('button', { name: 'common.maximize' }))

    expect(await screen.findByTestId('html-artifacts-popup')).toBeInTheDocument()
    expect(screen.queryByTestId('html-artifact-surface')).not.toBeInTheDocument()
    expect(screen.queryByTestId('interactive-html-webview')).not.toBeInTheDocument()
    expect(screen.getByTestId('html-preview-frame')).toBeInTheDocument()
    expect(mocks.HtmlPreviewFrame).toHaveBeenLastCalledWith(
      expect.objectContaining({
        html,
        sandbox: 'allow-same-origin',
        csp: expect.stringContaining("default-src 'none'")
      }),
      undefined
    )
    expect(mocks.HtmlArtifactsPopup).toHaveBeenLastCalledWith(
      expect.objectContaining({
        canCapturePreview: true,
        editable: true,
        html,
        onSave,
        open: true,
        title: 'Preview'
      }),
      undefined
    )
  })

  it('keeps the popup open and previews saved interactive HTML without another consent surface', async () => {
    const html = '<script>original()</script>'
    const updatedHtml = '<script>updated()</script>'
    const onSave = vi.fn()
    const { rerender } = render(
      <HtmlArtifactPopupHost>
        <HtmlArtifactView
          key="before-save"
          artifactId="artifact"
          html={html}
          title="Preview"
          onSave={onSave}
          editable
        />
      </HtmlArtifactPopupHost>
    )

    fireEvent.click(screen.getByRole('button', { name: 'html_artifacts.interactive_preview.action' }))
    fireEvent.click(screen.getByRole('button', { name: 'common.maximize' }))
    expect(await screen.findByTestId('html-artifacts-popup')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('html-artifacts-popup-save'))

    expect(onSave).toHaveBeenCalledWith(updatedHtml)
    expect(screen.getByTestId('html-artifacts-popup')).toBeInTheDocument()
    expect(screen.getByTestId('html-artifacts-popup-html')).toHaveTextContent(html)

    rerender(
      <HtmlArtifactPopupHost>
        <HtmlArtifactView
          key="after-save"
          artifactId="artifact"
          html={updatedHtml}
          title="Preview"
          onSave={onSave}
          editable
        />
      </HtmlArtifactPopupHost>
    )

    expect(screen.getByTestId('html-artifacts-popup')).toBeInTheDocument()
    expect(screen.getByTestId('html-artifacts-popup-html')).toHaveTextContent(updatedHtml)
    expect(screen.queryByTestId('html-artifact-consent-card')).not.toBeInTheDocument()
    expect(screen.getByTestId('interactive-html-webview')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('html-artifacts-popup-close'))

    expect(screen.queryByTestId('html-artifacts-popup')).not.toBeInTheDocument()
    expect(screen.getByTestId('interactive-html-webview')).toBeInTheDocument()
  })

  it('keeps the existing approval when a popup save is not written back', async () => {
    const html = '<script>original()</script>'
    const onSave = vi.fn()

    render(<HtmlArtifactView html={html} title="Preview" onSave={onSave} editable />)

    fireEvent.click(screen.getByRole('button', { name: 'html_artifacts.interactive_preview.action' }))
    fireEvent.click(screen.getByRole('button', { name: 'common.maximize' }))
    expect(await screen.findByTestId('html-artifacts-popup')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('html-artifacts-popup-save'))
    fireEvent.click(screen.getByTestId('html-artifacts-popup-close'))

    expect(onSave).toHaveBeenCalledWith('<script>updated()</script>')
    expect(screen.queryByTestId('html-artifact-consent-card')).not.toBeInTheDocument()
    expect(screen.getByTestId('interactive-html-webview')).toBeInTheDocument()
  })

  it('previews interactive HTML saved from a static popup without a consent surface', async () => {
    const onSave = vi.fn()
    const { rerender } = render(
      <HtmlArtifactView artifactId="artifact" html="<main>Static</main>" title="Preview" onSave={onSave} editable />
    )

    fireEvent.click(screen.getByRole('button', { name: 'common.maximize' }))
    expect(await screen.findByTestId('html-artifacts-popup')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('html-artifacts-popup-save'))

    rerender(
      <HtmlArtifactView
        artifactId="artifact"
        html="<script>updated()</script>"
        title="Preview"
        onSave={onSave}
        editable
      />
    )

    expect(screen.queryByTestId('html-artifact-consent-card')).not.toBeInTheDocument()
    expect(screen.getByTestId('interactive-html-webview')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('html-artifacts-popup-close'))

    expect(screen.queryByTestId('html-artifact-consent-card')).not.toBeInTheDocument()
    expect(screen.getByTestId('interactive-html-webview')).toBeInTheDocument()
  })

  it('routes webview boundary wheels through the scroll runtime', () => {
    const scrollByWheel = vi.fn(() => true)
    renderWithScrollRuntime(<HtmlArtifactView html="<script>go()</script>" title="Preview" />, { scrollByWheel })
    fireEvent.click(screen.getByRole('button', { name: 'html_artifacts.interactive_preview.action' }))

    const webview = screen.getByTestId('interactive-html-webview')
    const src = webview.getAttribute('src')
    if (!src) throw new Error('Expected an instrumented webview source')
    const instrumentedHtml = decodeURIComponent(src.slice(src.indexOf(',') + 1))
    const messagePrefix = instrumentedHtml.match(/__cherry_html_artifact_[^:]+:/)?.[0]
    if (!messagePrefix) throw new Error('Expected the bridge message prefix')

    const event = new Event('console-message') as Event & { message: string }
    Object.defineProperty(event, 'message', {
      configurable: true,
      value: `${messagePrefix}${JSON.stringify({ type: 'wheel', value: 480 })}`
    })
    webview.dispatchEvent(event)

    expect(scrollByWheel).toHaveBeenCalledWith(480)
  })

  it('renders static inline HTML immediately in the restricted iframe', () => {
    const html = '<main><style>h1 { color: red; }</style><h1>Hello</h1></main>'

    render(<HtmlArtifactView html={html} title="Preview" />)

    expect(mocks.HtmlPreviewFrame).toHaveBeenCalledWith(
      expect.objectContaining({
        html,
        sandbox: 'allow-same-origin',
        csp: expect.stringContaining("default-src 'none'"),
        stableScrollbarGutter: true
      }),
      undefined
    )
  })

  it('requires new consent when interactive HTML content changes', () => {
    const { rerender } = render(<HtmlArtifactView html="<script>one()</script>" title="Preview" />)

    fireEvent.click(screen.getByRole('button', { name: 'html_artifacts.interactive_preview.action' }))
    expect(screen.getByTestId('interactive-html-webview')).toBeInTheDocument()

    rerender(<HtmlArtifactView html="<script>two()</script>" title="Preview" />)

    expect(screen.getByTestId('html-artifact-consent-card')).toBeInTheDocument()
    expect(screen.queryByTestId('html-artifact-surface')).not.toBeInTheDocument()
    expect(screen.queryByTestId('interactive-html-webview')).not.toBeInTheDocument()
  })

  it('adapts the surface height to the iframe content within the conversation viewport', () => {
    render(<HtmlArtifactView html="<main>Page</main>" title="Preview" />)

    const surface = screen.getByTestId('html-artifact-surface')

    expect(surface).toHaveStyle({ height: '240px' })
    const setPreviewContentHeight = createPreviewContentHeightController()

    setPreviewContentHeight(180)
    expect(surface).toHaveStyle({ height: '180px' })

    setPreviewContentHeight(360)
    expect(surface).toHaveStyle({ height: '360px' })

    setPreviewContentHeight(1200)
    expect(surface).toHaveStyle({ height: '576px' })

    setPreviewContentHeight(160)
    expect(surface).toHaveStyle({ height: '160px' })
  })

  it('settles a fixed-size embedded iframe without further surface style mutations', async () => {
    // a fixed-size embedded iframe alternately selected incompatible content extents and never settled
    render(
      <HtmlArtifactView
        html='<iframe src="https://example.invalid/x" height="450"></iframe>'
        title="Preview"
        kind="fragment"
      />
    )

    const surface = screen.getByTestId('html-artifact-surface')
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    const body = iframe.contentDocument?.body
    if (!body) throw new Error('Expected iframe body')
    const frameDocument = body.ownerDocument
    body.style.margin = '8px'
    body.style.padding = '0'
    body.style.border = '0'
    const nestedFrame = frameDocument.createElement('iframe')
    body.replaceChildren(nestedFrame)
    Object.defineProperty(iframe, 'clientHeight', {
      configurable: true,
      get: () => Number.parseFloat(surface.style.height)
    })
    Object.defineProperty(body, 'scrollHeight', { configurable: true, get: () => 460 })
    Object.defineProperty(frameDocument.documentElement, 'scrollHeight', {
      configurable: true,
      get: () => Math.max(475, iframe.clientHeight)
    })
    Object.defineProperty(frameDocument, 'scrollingElement', {
      configurable: true,
      value: frameDocument.documentElement
    })
    vi.spyOn(body, 'getBoundingClientRect').mockReturnValue({
      top: 8,
      height: 459.5,
      bottom: 467.5,
      width: 100
    } as DOMRect)
    vi.spyOn(nestedFrame, 'getBoundingClientRect').mockReturnValue({
      top: 8,
      height: 454,
      bottom: 462,
      width: 100
    } as DOMRect)
    const frameRange = (iframe.contentWindow as unknown as { Range: typeof Range }).Range
    const rangePrototype = frameRange.prototype as Range & { getBoundingClientRect?: unknown }
    const originalRangeGetBoundingClientRect = rangePrototype.getBoundingClientRect
    Object.defineProperty(rangePrototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ bottom: 462, height: 454, width: 100 }) as DOMRect
    })

    fireEvent.load(iframe)
    expect(surface).toHaveStyle({ height: '475px' })

    let styleMutations = 0
    const observer = new MutationObserver((records) => {
      styleMutations += records.length
    })
    observer.observe(surface, { attributes: true, attributeFilter: ['style'] })

    try {
      for (let round = 0; round < 5; round += 1) {
        await act(async () => {
          fireEvent.load(iframe)
        })
        expect(surface).toHaveStyle({ height: '475px' })
        for (const callback of [...mocks.resizeObserverCallbacks]) {
          await act(async () => callback([], {} as ResizeObserver))
          expect(surface).toHaveStyle({ height: '475px' })
        }
        expect(styleMutations + observer.takeRecords().length).toBe(0)
      }
    } finally {
      observer.disconnect()
      if (originalRangeGetBoundingClientRect === undefined) {
        delete (rangePrototype as { getBoundingClientRect?: unknown }).getBoundingClientRect
      } else {
        Object.defineProperty(rangePrototype, 'getBoundingClientRect', {
          configurable: true,
          value: originalRangeGetBoundingClientRect
        })
      }
    }
  })

  it('settles viewport-driven body geometry without further surface style mutations', async () => {
    // A viewport-height body with bottom padding must not grow the preview on every measurement.
    render(
      <HtmlArtifactView
        html='<style>body{min-height:100vh;margin:0;padding-bottom:1px}</style><div style="height:20px">x</div>'
        title="Preview"
      />
    )

    const surface = screen.getByTestId('html-artifact-surface')
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    const frameDocument = iframe.contentDocument
    if (!frameDocument) throw new Error('Expected iframe document')

    const { body, documentElement } = frameDocument
    body.style.cssText = 'min-height:100vh;margin:0;padding-bottom:1px'
    const child = frameDocument.createElement('div')
    child.textContent = 'x'
    child.style.height = '20px'
    body.replaceChildren(child)
    Object.defineProperty(iframe, 'clientHeight', {
      configurable: true,
      get: () => Number.parseFloat(surface.style.height)
    })
    Object.defineProperty(body, 'scrollHeight', {
      configurable: true,
      get: () => iframe.clientHeight + 1
    })
    Object.defineProperty(documentElement, 'scrollHeight', {
      configurable: true,
      get: () => iframe.clientHeight + 1
    })
    vi.spyOn(body, 'getBoundingClientRect').mockImplementation(
      () => ({ bottom: iframe.clientHeight + 1, height: iframe.clientHeight + 1, width: 100 }) as DOMRect
    )
    vi.spyOn(child, 'getBoundingClientRect').mockReturnValue({ bottom: 20, height: 20, width: 100 } as DOMRect)
    const frameRange = (iframe.contentWindow as unknown as { Range: typeof Range }).Range
    const rangePrototype = frameRange.prototype as Range & { getBoundingClientRect?: unknown }
    const originalRangeGetBoundingClientRect = rangePrototype.getBoundingClientRect
    Object.defineProperty(rangePrototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ bottom: 23, height: 20, width: 100 }) as DOMRect
    })

    let styleMutations = 0
    const observer = new MutationObserver((records) => {
      styleMutations += records.length
    })

    try {
      await act(async () => {
        fireEvent.load(iframe)
      })
      expect(surface).toHaveStyle({ height: '24px' })
      observer.observe(surface, { attributes: true, attributeFilter: ['style'] })

      for (let round = 0; round < 10; round += 1) {
        await act(async () => {
          fireEvent.load(iframe)
        })
        expect(surface).toHaveStyle({ height: '24px' })
        for (const callback of [...mocks.resizeObserverCallbacks]) {
          await act(async () => callback([], {} as ResizeObserver))
          expect(surface).toHaveStyle({ height: '24px' })
        }
        expect(styleMutations + observer.takeRecords().length).toBe(0)
      }
    } finally {
      observer.disconnect()
      if (originalRangeGetBoundingClientRect === undefined) {
        delete (rangePrototype as { getBoundingClientRect?: unknown }).getBoundingClientRect
      } else {
        Object.defineProperty(rangePrototype, 'getBoundingClientRect', {
          configurable: true,
          value: originalRangeGetBoundingClientRect
        })
      }
    }
  })

  it('rejects a body filling the frame without further surface style mutations', async () => {
    // A body filling the frame must not feed its bottom margin back into the next measurement.
    render(
      <HtmlArtifactView
        html='<style>body{min-height:100vh;margin:0 0 1px}</style><div style="height:20px">x</div>'
        title="Preview"
      />
    )

    const surface = screen.getByTestId('html-artifact-surface')
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    const frameDocument = iframe.contentDocument
    if (!frameDocument) throw new Error('Expected iframe document')

    const { body, documentElement } = frameDocument
    body.style.cssText = 'min-height:100vh;margin:0 0 1px'
    const child = frameDocument.createElement('div')
    child.textContent = 'x'
    child.style.height = '20px'
    body.replaceChildren(child)
    Object.defineProperty(iframe, 'clientHeight', {
      configurable: true,
      get: () => Number.parseFloat(surface.style.height)
    })
    Object.defineProperty(body, 'scrollHeight', {
      configurable: true,
      get: () => iframe.clientHeight + 1
    })
    Object.defineProperty(documentElement, 'scrollHeight', {
      configurable: true,
      get: () => iframe.clientHeight + 1
    })
    vi.spyOn(body, 'getBoundingClientRect').mockImplementation(
      () => ({ bottom: iframe.clientHeight, height: iframe.clientHeight, width: 100 }) as DOMRect
    )
    vi.spyOn(child, 'getBoundingClientRect').mockReturnValue({ bottom: 20, height: 20, width: 100 } as DOMRect)
    const frameRange = (iframe.contentWindow as unknown as { Range: typeof Range }).Range
    const rangePrototype = frameRange.prototype as Range & { getBoundingClientRect?: unknown }
    const originalRangeGetBoundingClientRect = rangePrototype.getBoundingClientRect
    Object.defineProperty(rangePrototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ bottom: 23, height: 20, width: 100 }) as DOMRect
    })

    let styleMutations = 0
    const observer = new MutationObserver((records) => {
      styleMutations += records.length
    })

    try {
      await act(async () => {
        fireEvent.load(iframe)
      })
      const firstHeight = surface.style.height
      observer.observe(surface, { attributes: true, attributeFilter: ['style'] })

      for (let round = 0; round < 10; round += 1) {
        await act(async () => {
          fireEvent.load(iframe)
        })
        expect(surface.style.height).toBe(firstHeight)
        for (const callback of [...mocks.resizeObserverCallbacks]) {
          await act(async () => callback([], {} as ResizeObserver))
          expect(surface.style.height).toBe(firstHeight)
        }
        expect(styleMutations + observer.takeRecords().length).toBe(0)
      }
    } finally {
      observer.disconnect()
      if (originalRangeGetBoundingClientRect === undefined) {
        delete (rangePrototype as { getBoundingClientRect?: unknown }).getBoundingClientRect
      } else {
        Object.defineProperty(rangePrototype, 'getBoundingClientRect', {
          configurable: true,
          value: originalRangeGetBoundingClientRect
        })
      }
    }
  })

  it('rejects a body below the frame without further surface style mutations', async () => {
    // A body below the frame must not feed its bottom margin back into the next measurement.
    render(
      <HtmlArtifactView
        html='<style>body{min-height:99vh;margin:0 0 1px}</style><div style="height:20px">x</div>'
        title="Preview"
      />
    )

    const surface = screen.getByTestId('html-artifact-surface')
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    const frameDocument = iframe.contentDocument
    if (!frameDocument) throw new Error('Expected iframe document')

    const { body, documentElement } = frameDocument
    body.style.cssText = 'min-height:99vh;margin:0 0 1px'
    const child = frameDocument.createElement('div')
    child.textContent = 'x'
    child.style.height = '20px'
    body.replaceChildren(child)
    Object.defineProperty(iframe, 'clientHeight', {
      configurable: true,
      get: () => Number.parseFloat(surface.style.height)
    })
    Object.defineProperty(body, 'scrollHeight', {
      configurable: true,
      get: () => iframe.clientHeight + 1
    })
    Object.defineProperty(documentElement, 'scrollHeight', {
      configurable: true,
      get: () => iframe.clientHeight + 1
    })
    vi.spyOn(body, 'getBoundingClientRect').mockImplementation(
      () => ({ bottom: iframe.clientHeight * 0.99, height: iframe.clientHeight * 0.99, width: 100 }) as DOMRect
    )
    vi.spyOn(child, 'getBoundingClientRect').mockReturnValue({ bottom: 20, height: 20, width: 100 } as DOMRect)
    const frameRange = (iframe.contentWindow as unknown as { Range: typeof Range }).Range
    const rangePrototype = frameRange.prototype as Range & { getBoundingClientRect?: unknown }
    const originalRangeGetBoundingClientRect = rangePrototype.getBoundingClientRect
    Object.defineProperty(rangePrototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ bottom: 23, height: 20, width: 100 }) as DOMRect
    })

    let styleMutations = 0
    const observer = new MutationObserver((records) => {
      styleMutations += records.length
    })

    try {
      await act(async () => {
        fireEvent.load(iframe)
      })
      const firstHeight = surface.style.height
      observer.observe(surface, { attributes: true, attributeFilter: ['style'] })

      for (let round = 0; round < 10; round += 1) {
        await act(async () => {
          fireEvent.load(iframe)
        })
        expect(surface.style.height).toBe(firstHeight)
        for (const callback of [...mocks.resizeObserverCallbacks]) {
          await act(async () => callback([], {} as ResizeObserver))
          expect(surface.style.height).toBe(firstHeight)
        }
        expect(styleMutations + observer.takeRecords().length).toBe(0)
      }
    } finally {
      observer.disconnect()
      if (originalRangeGetBoundingClientRect === undefined) {
        delete (rangePrototype as { getBoundingClientRect?: unknown }).getBoundingClientRect
      } else {
        Object.defineProperty(rangePrototype, 'getBoundingClientRect', {
          configurable: true,
          value: originalRangeGetBoundingClientRect
        })
      }
    }
  })

  it('keeps CSS-generated overflow visible after fitting the iframe and shrinks when the overflow disappears', () => {
    render(<HtmlArtifactView html="<main>Weather</main>" title="Preview" />)

    const surface = screen.getByTestId('html-artifact-surface')
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    const frameDocument = iframe.contentDocument
    if (!frameDocument) throw new Error('Expected iframe document')

    const { body, documentElement } = frameDocument
    body.style.cssText = 'margin:0;border-top:20px solid'
    const content = frameDocument.createElement('main')
    body.replaceChildren(content)
    let overflowHeight = 290
    Object.defineProperty(iframe, 'clientHeight', { get: () => Number.parseFloat(surface.style.height) })
    Object.defineProperty(body, 'clientHeight', { value: 180 })
    Object.defineProperty(body, 'clientTop', { value: 20 })
    Object.defineProperty(body, 'scrollHeight', { get: () => overflowHeight })
    Object.defineProperty(documentElement, 'scrollHeight', {
      get: () => Math.max(overflowHeight + 20, iframe.clientHeight)
    })
    vi.spyOn(content, 'getBoundingClientRect').mockReturnValue({ bottom: 200, height: 180, width: 100 } as DOMRect)

    const notifyResize = () => {
      act(() => {
        for (const callback of mocks.resizeObserverCallbacks) callback([], {} as ResizeObserver)
      })
    }

    fireEvent.load(iframe)
    expect(surface).toHaveStyle({ height: '310px' })
    notifyResize()
    expect(surface).toHaveStyle({ height: '310px' })

    overflowHeight = 180
    notifyResize()
    expect(surface).toHaveStyle({ height: '200px' })
  })

  it('drops a remembered overflow extent when the content shrinks', () => {
    // Remembering an overflow extent must not pin the surface after a real content shrink.
    render(<HtmlArtifactView html="<main>Page</main>" title="Preview" />)

    const surface = screen.getByTestId('html-artifact-surface')
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    const frameDocument = iframe.contentDocument
    if (!frameDocument) throw new Error('Expected iframe document')

    const { body, documentElement } = frameDocument
    body.style.margin = '0'
    const content = frameDocument.createElement('main')
    body.replaceChildren(content)
    let sweep = 470
    let overflowing = true
    Object.defineProperty(iframe, 'clientHeight', {
      configurable: true,
      get: () => Number.parseFloat(surface.style.height)
    })
    Object.defineProperty(body, 'scrollHeight', { configurable: true, get: () => 0 })
    Object.defineProperty(documentElement, 'scrollHeight', {
      configurable: true,
      get: () => (overflowing ? 475 : iframe.clientHeight)
    })
    vi.spyOn(content, 'getBoundingClientRect').mockImplementation(
      () => ({ bottom: sweep, height: sweep, width: 100 }) as DOMRect
    )

    fireEvent.load(iframe)
    expect(surface).toHaveStyle({ height: '475px' })

    overflowing = false
    const observer = new MutationObserver(() => {})
    observer.observe(surface, { attributes: true, attributeFilter: ['style'] })
    try {
      act(() => {
        for (const callback of [...mocks.resizeObserverCallbacks]) callback([], {} as ResizeObserver)
      })
      expect(surface).toHaveStyle({ height: '475px' })
      expect(observer.takeRecords()).toHaveLength(0)
    } finally {
      observer.disconnect()
    }

    sweep = 100
    act(() => {
      for (const callback of [...mocks.resizeObserverCallbacks]) callback([], {} as ResizeObserver)
    })
    expect(surface).toHaveStyle({ height: '100px' })
  })

  it('drops a remembered overflow extent when the sweep shrinks inside the former gap band', () => {
    render(<HtmlArtifactView html="<main>Page</main>" title="Preview" />)

    const surface = screen.getByTestId('html-artifact-surface')
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    const frameDocument = iframe.contentDocument
    if (!frameDocument) throw new Error('Expected iframe document')

    const { body, documentElement } = frameDocument
    body.style.margin = '0'
    const content = frameDocument.createElement('main')
    body.replaceChildren(content)
    let sweep = 310
    let overflowing = true
    Object.defineProperty(iframe, 'clientHeight', {
      configurable: true,
      get: () => Number.parseFloat(surface.style.height)
    })
    Object.defineProperty(body, 'scrollHeight', { configurable: true, get: () => 0 })
    Object.defineProperty(documentElement, 'scrollHeight', {
      configurable: true,
      get: () => (overflowing ? 316 : iframe.clientHeight)
    })
    vi.spyOn(content, 'getBoundingClientRect').mockImplementation(
      () => ({ bottom: sweep, height: sweep, width: 100 }) as DOMRect
    )

    fireEvent.load(iframe)
    expect(surface).toHaveStyle({ height: '316px' })

    overflowing = false
    act(() => {
      for (const callback of [...mocks.resizeObserverCallbacks]) callback([], {} as ResizeObserver)
    })
    expect(surface).toHaveStyle({ height: '316px' })

    sweep = 306
    act(() => {
      for (const callback of [...mocks.resizeObserverCallbacks]) callback([], {} as ResizeObserver)
    })
    expect(surface).toHaveStyle({ height: '306px' })
  })

  it('stabilizes at the natural height when a nested bottom margin collapses through its wrapper', () => {
    render(<HtmlArtifactView html="<main><p>Page</p></main>" title="Preview" />)

    const surface = screen.getByTestId('html-artifact-surface')
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    const frameDocument = iframe.contentDocument
    if (!frameDocument) throw new Error('Expected iframe document')

    const { body, documentElement } = frameDocument
    body.style.margin = '8px'
    const wrapper = frameDocument.createElement('main')
    const paragraph = frameDocument.createElement('p')
    paragraph.style.marginBottom = '16px'
    wrapper.append(paragraph)
    body.replaceChildren(wrapper)

    Object.defineProperty(iframe, 'clientHeight', {
      configurable: true,
      get: () => Number.parseFloat(surface.style.height) || 0
    })
    Object.defineProperty(body, 'scrollHeight', { configurable: true, get: () => 183 })
    Object.defineProperty(documentElement, 'scrollHeight', {
      configurable: true,
      get: () => Math.max(221, iframe.clientHeight)
    })
    vi.spyOn(wrapper, 'getBoundingClientRect').mockReturnValue({
      bottom: 204.6875,
      height: 183.25,
      width: 100
    } as DOMRect)
    vi.spyOn(paragraph, 'getBoundingClientRect').mockReturnValue({
      bottom: 204.6875,
      height: 20,
      width: 100
    } as DOMRect)

    fireEvent.load(iframe)
    expect(surface).toHaveStyle({ height: '221px' })

    for (const callback of mocks.resizeObserverCallbacks) {
      act(() => callback([], {} as ResizeObserver))
      expect(surface).toHaveStyle({ height: '221px' })
    }
  })

  it('stabilizes at the natural height when bare text extends below the last element', () => {
    render(<HtmlArtifactView html="<task-notification>Task done.</task-notification>  trailing text" title="Preview" />)

    const surface = screen.getByTestId('html-artifact-surface')
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    const frameDocument = iframe.contentDocument
    if (!frameDocument) throw new Error('Expected iframe document')

    const { body, documentElement } = frameDocument
    body.style.margin = '8px'
    const notice = frameDocument.createElement('task-notification')
    notice.textContent = 'Task a6034e1f3607dfc0b completed.\nTask output file: /private/tmp/long-task-output.path'
    body.replaceChildren(notice)
    body.append('  在 macOS 的系统演进中……')

    Object.defineProperty(iframe, 'clientHeight', {
      configurable: true,
      get: () => Number.parseFloat(surface.style.height) || 0
    })
    Object.defineProperty(body, 'scrollHeight', { configurable: true, get: () => 135 })
    Object.defineProperty(documentElement, 'scrollHeight', { configurable: true, get: () => 135 })
    // Element measurement stops at the <task-notification> box (91px); the bare text node after it
    // reaches 127px. Without the whole-body range the surface flips 99↔135 under the observer.
    vi.spyOn(notice, 'getBoundingClientRect').mockReturnValue({ bottom: 91, height: 40, width: 300 } as DOMRect)
    // jsdom keeps each iframe in its own realm, so the frame's Range constructor differs from the
    // host global; mock the one getIframeContentHeight actually calls createRange() on.
    const frameRange = (iframe.contentWindow as unknown as { Range: typeof Range }).Range
    const rangePrototype = frameRange.prototype as Range & { getBoundingClientRect?: unknown }
    const originalRangeGetBoundingClientRect = rangePrototype.getBoundingClientRect
    Object.defineProperty(rangePrototype, 'getBoundingClientRect', {
      configurable: true,
      value: vi.fn(() => ({ bottom: 127, height: 30, width: 300 }) as DOMRect)
    })

    try {
      fireEvent.load(iframe)
      expect(surface).toHaveStyle({ height: '135px' })

      for (const callback of mocks.resizeObserverCallbacks) {
        act(() => callback([], {} as ResizeObserver))
        expect(surface).toHaveStyle({ height: '135px' })
      }
    } finally {
      if (originalRangeGetBoundingClientRect === undefined) {
        delete (rangePrototype as { getBoundingClientRect?: unknown }).getBoundingClientRect
      }
    }
  })

  it('uses the scroll height directly for scrollable content without sweeping every element', () => {
    render(<HtmlArtifactView html="<main>Page</main>" title="Preview" />)

    const surface = screen.getByTestId('html-artifact-surface')
    const setPreviewContentHeight = createPreviewContentHeightController()
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    const body = iframe.contentDocument?.body
    if (!body) throw new Error('Expected iframe body')

    const sweepSpy = vi.spyOn(body, 'querySelectorAll')

    setPreviewContentHeight(1200)

    expect(surface).toHaveStyle({ height: '576px' })
    expect(sweepSpy).not.toHaveBeenCalled()
  })

  it('re-measures on DOM mutations without rebuilding observers', async () => {
    render(<HtmlArtifactView html="<main>Page</main>" title="Preview" />)

    const surface = screen.getByTestId('html-artifact-surface')
    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    const frameDocument = iframe.contentDocument
    const body = frameDocument?.body
    if (!frameDocument || !body) throw new Error('Expected iframe document')

    const content = frameDocument.createElement('main')
    body.replaceChildren(content)
    body.style.margin = '0'
    Object.defineProperty(iframe, 'clientHeight', {
      configurable: true,
      get: () => Number.parseFloat(surface.style.height) || 240
    })
    Object.defineProperty(body, 'scrollHeight', { configurable: true, get: () => 0 })
    Object.defineProperty(frameDocument.documentElement, 'scrollHeight', { configurable: true, get: () => 0 })
    vi.spyOn(content, 'getBoundingClientRect').mockReturnValue({ bottom: 180, height: 180, width: 100 } as DOMRect)

    fireEvent.load(iframe)
    expect(surface).toHaveStyle({ height: '180px' })

    const observeSpy = vi.spyOn(ResizeObserver.prototype, 'observe')
    const tall = frameDocument.createElement('div')
    vi.spyOn(tall, 'getBoundingClientRect').mockReturnValue({ bottom: 300, height: 300, width: 100 } as DOMRect)

    await act(async () => {
      content.appendChild(tall)
    })

    // The mutation re-measured through syncHeight with the new content bottom.
    expect(surface).toHaveStyle({ height: '300px' })

    // Count only observer activity from here on: a size-neutral mutation must
    // re-measure without rebuilding observers.
    observeSpy.mockClear()
    const idle = frameDocument.createElement('span')
    vi.spyOn(idle, 'getBoundingClientRect').mockReturnValue({ bottom: 300, height: 0, width: 0 } as DOMRect)

    await act(async () => {
      content.appendChild(idle)
    })

    expect(surface).toHaveStyle({ height: '300px' })
    expect(observeSpy).not.toHaveBeenCalled()
  })

  it('renders a streaming fragment as a restricted DOM preview', () => {
    const html = '<div><script>document.body.textContent = "interactive"</script></div>'
    render(<HtmlArtifactView html={html} title="Preview" kind="fragment" isStreaming />)

    expect(screen.getByTestId('html-preview-frame')).toBeInTheDocument()
    expect(screen.queryByTestId('html-artifact-consent-card')).not.toBeInTheDocument()
    expect(screen.queryByTestId('interactive-html-webview')).not.toBeInTheDocument()
    expect(mocks.HtmlPreviewFrame).toHaveBeenCalledWith(
      expect.objectContaining({
        html,
        sandbox: 'allow-same-origin',
        csp: expect.stringContaining("default-src 'none'")
      }),
      undefined
    )
  })

  it('paces preview rebuilds while streaming and settles on the exact final HTML', () => {
    vi.useFakeTimers()

    try {
      const getRenderedHtml = () => mocks.HtmlPreviewFrame.mock.lastCall?.[0].html
      const chunkAt = (count: number) => `<div>${'chunk '.repeat(count)}</div>`

      const { rerender } = render(<HtmlArtifactView html={chunkAt(1)} title="Preview" kind="fragment" isStreaming />)
      expect(getRenderedHtml()).toBe(chunkAt(1))

      // Ten chunks inside one refresh window must not cost ten document rebuilds.
      const rebuildsBeforeChunks = mocks.HtmlPreviewFrame.mock.calls.length
      for (let count = 2; count <= 11; count += 1) {
        rerender(<HtmlArtifactView html={chunkAt(count)} title="Preview" kind="fragment" isStreaming />)
      }
      expect(getRenderedHtml()).toBe(chunkAt(1))

      act(() => {
        vi.advanceTimersByTime(250)
      })
      expect(getRenderedHtml()).toBe(chunkAt(11))
      expect(mocks.HtmlPreviewFrame.mock.calls.length - rebuildsBeforeChunks).toBeLessThan(10)

      // Completion must not wait for the next tick, and must not land on a paced snapshot.
      rerender(<HtmlArtifactView html={chunkAt(12)} title="Preview" kind="fragment" isStreaming />)
      rerender(<HtmlArtifactView html={chunkAt(12)} title="Preview" kind="fragment" />)
      expect(getRenderedHtml()).toBe(chunkAt(12))
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops pacing timers once unmounted', () => {
    vi.useFakeTimers()

    try {
      const { unmount } = render(
        <HtmlArtifactView html="<div>Partial</div>" title="Preview" kind="fragment" isStreaming />
      )
      unmount()

      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a fragment in the script-less preview once streaming ends, never gating it', () => {
    const html = '<div><script>document.body.textContent = "interactive"</script></div>'
    const { rerender } = render(<HtmlArtifactView html={html} title="Preview" kind="fragment" isStreaming />)

    rerender(<HtmlArtifactView html={html} title="Preview" kind="fragment" />)

    expect(screen.getByTestId('html-preview-frame')).toBeInTheDocument()
    expect(screen.queryByTestId('html-artifact-consent-card')).not.toBeInTheDocument()
    expect(screen.queryByTestId('interactive-html-webview')).not.toBeInTheDocument()
    // The gate is unnecessary precisely because the frame can never run the script.
    expect(mocks.HtmlPreviewFrame).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sandbox: 'allow-same-origin',
        csp: expect.stringContaining("default-src 'none'")
      }),
      undefined
    )
  })

  it('gates an interactive document but leaves a safe one ungated', () => {
    const { rerender } = render(
      <HtmlArtifactView html="<html><body><script>go()</script></body></html>" title="Preview" kind="document" />
    )
    expect(screen.getByTestId('html-artifact-consent-card')).toBeInTheDocument()

    rerender(<HtmlArtifactView html="<html><body><h1>Static</h1></body></html>" title="Preview" kind="document" />)
    expect(screen.queryByTestId('html-artifact-consent-card')).not.toBeInTheDocument()
    expect(screen.getByTestId('html-preview-frame')).toBeInTheDocument()
  })

  it('falls back to the gated document path when no classification is supplied', () => {
    render(<HtmlArtifactView html="<script>go()</script>" title="Preview" />)

    expect(screen.getByTestId('html-artifact-consent-card')).toBeInTheDocument()
  })

  it('routes iframe boundary wheel intent through the scroll runtime', () => {
    const notifyWheelIntent = vi.fn()
    renderWithScrollRuntime(<HtmlArtifactView html="<main>Page</main>" title="Preview" />, { notifyWheelIntent })

    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    fireEvent.load(iframe)
    const frameDocument = iframe.contentDocument
    if (!frameDocument) throw new Error('Expected iframe document')

    // A wheel inside the frame's own document never reaches the list on its own.
    frameDocument.body.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }))

    expect(notifyWheelIntent).toHaveBeenCalledWith(-120)
  })

  it('keeps wheels consumed by an iframe scroller independent from the message scroller', () => {
    const notifyWheelIntent = vi.fn()
    renderWithScrollRuntime(<HtmlArtifactView html="<main>Page</main>" title="Preview" />, { notifyWheelIntent })

    const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
    fireEvent.load(iframe)
    const frameDocument = iframe.contentDocument
    if (!frameDocument) throw new Error('Expected iframe document')

    const region = frameDocument.createElement('div')
    region.style.overflowY = 'auto'
    Object.defineProperty(region, 'clientHeight', { configurable: true, value: 100 })
    Object.defineProperty(region, 'scrollHeight', { configurable: true, value: 300 })
    Object.defineProperty(region, 'scrollTop', { configurable: true, value: 50, writable: true })
    frameDocument.body.append(region)

    region.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true }))

    expect(notifyWheelIntent).not.toHaveBeenCalled()
  })

  it('delays iframe scrolling after hover and locks it again on mouse leave', () => {
    vi.useFakeTimers()

    try {
      const scrollByWheel = vi.fn(() => true)
      renderWithScrollRuntime(<HtmlArtifactView html="<main>Page</main>" title="Preview" />, { scrollByWheel })

      const viewport = screen.getByTestId('adaptive-html-preview')
      const iframe = screen.getByTestId<HTMLIFrameElement>('html-preview-frame')
      fireEvent.load(iframe)
      const frameDocument = iframe.contentDocument
      if (!frameDocument) throw new Error('Expected iframe document')

      fireEvent.mouseEnter(viewport)
      const lockedWheel = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true })
      frameDocument.body.dispatchEvent(lockedWheel)

      expect(lockedWheel.defaultPrevented).toBe(true)
      expect(scrollByWheel).toHaveBeenLastCalledWith(120)

      void act(() => vi.advanceTimersByTime(300))
      const activeWheel = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true })
      frameDocument.body.dispatchEvent(activeWheel)

      expect(activeWheel.defaultPrevented).toBe(false)
      expect(scrollByWheel).toHaveBeenCalledTimes(1)

      fireEvent.mouseLeave(viewport)
      const relockedWheel = new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true })
      frameDocument.body.dispatchEvent(relockedWheel)

      expect(relockedWheel.defaultPrevented).toBe(true)
      expect(scrollByWheel).toHaveBeenLastCalledWith(-120)
    } finally {
      vi.useRealTimers()
    }
  })

  it('opens the HTML source externally from the inline controls', async () => {
    render(<HtmlArtifactView html="<main>Page</main>" title="Preview" />)

    fireEvent.click(screen.getByRole('button', { name: 'chat.artifacts.button.openExternal' }))

    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('system.shell.open_path', '/tmp/artifacts-preview.html')
    )
    expect(mocks.createTempFile).toHaveBeenCalledWith('artifacts-preview.html')
    expect(mocks.write).toHaveBeenCalledWith('/tmp/artifacts-preview.html', '<main>Page</main>')
  })

  it('downloads the HTML source from the inline controls', async () => {
    render(<HtmlArtifactView html="<main>Page</main>" title="Preview Page" />)

    fireEvent.click(screen.getByRole('button', { name: 'code_block.download.label' }))

    await waitFor(() => expect(mocks.save).toHaveBeenCalledWith('Preview-Page.html', '<main>Page</main>'))
    expect(mocks.toastSuccess).toHaveBeenCalledWith('message.download.success')
  })

  it('copies the entire untrimmed source instead of displayed or selected content', async () => {
    const user = userEvent.setup()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const html = ` \t\n<!-- SOURCE START -->\n\n${Array.from(
      { length: 1000 },
      (_, index) => `<p data-line="${String(index).padStart(4, '0')}">Line ${index}</p>`
    ).join('\n')}\n\n<!-- SOURCE END -->\n\t `
    render(<HtmlArtifactView html={html} title="Preview" />)

    await user.click(screen.getByRole('button', { name: 'code_block.copy.source' }))
    expect(writeText).toHaveBeenCalledExactlyOnceWith(html)
    writeText.mockClear()
    await user.click(screen.getByRole('button', { name: 'html_artifacts.code' }))
    await user.click(screen.getByRole('button', { name: 'code_block.copy.source' }))

    expect(writeText).toHaveBeenCalledExactlyOnceWith(html)
    expect(mocks.toastSuccess).toHaveBeenCalledWith('code_block.copy.success')
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(
      within(screen.getByRole('button', { name: 'code_block.copy.source' })).getByRole('img', { name: 'Copied' })
    ).toBeInTheDocument()
  })

  it('copies the current html after rerender instead of capturing the initial source', async () => {
    const user = userEvent.setup()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const { rerender } = render(<HtmlArtifactView html="<p>Original</p>" title="Preview" />)

    await user.click(screen.getByRole('button', { name: 'html_artifacts.code' }))
    await user.click(screen.getByRole('button', { name: 'code_block.copy.source' }))
    rerender(<HtmlArtifactView html={' \n<p>Updated</p>\n '} title="Preview" />)
    await user.click(screen.getByRole('button', { name: 'code_block.copy.source' }))

    expect(writeText).toHaveBeenNthCalledWith(1, '<p>Original</p>')
    expect(writeText).toHaveBeenNthCalledWith(2, ' \n<p>Updated</p>\n ')
  })

  it.each(['rejected', 'throwing'] as const)(
    'reports a %s clipboard write and clears previous success feedback',
    async (failure) => {
      const user = userEvent.setup()
      const error = new Error('Clipboard unavailable')
      const writeText = vi.fn().mockImplementation(() => {
        if (failure === 'throwing') throw error
        return Promise.reject(error)
      })
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
      render(<HtmlArtifactView html="<p>Source</p>" title="Preview" />)
      await user.click(screen.getByRole('button', { name: 'html_artifacts.code' }))
      const copyButton = screen.getByRole('button', { name: 'code_block.copy.source' })

      await user.click(copyButton)

      expect(mocks.toastError).toHaveBeenCalledWith('code_block.copy.failed')
      expect(mocks.loggerError).toHaveBeenCalledWith(expect.any(String), error)
      expect(mocks.toastSuccess).not.toHaveBeenCalled()
      expect(within(copyButton).queryByRole('img', { name: 'Copied' })).not.toBeInTheDocument()

      writeText.mockResolvedValueOnce(undefined)
      await user.click(copyButton)
      expect(within(copyButton).getByRole('img', { name: 'Copied' })).toBeInTheDocument()
      mocks.toastSuccess.mockClear()
      mocks.toastError.mockClear()
      mocks.loggerError.mockClear()

      await user.click(copyButton)

      expect(mocks.toastError).toHaveBeenCalledWith('code_block.copy.failed')
      expect(mocks.loggerError).toHaveBeenCalledWith(expect.any(String), error)
      expect(mocks.toastSuccess).not.toHaveBeenCalled()
      expect(copyButton).toHaveAccessibleName('code_block.copy.source')
      expect(within(copyButton).queryByRole('img', { name: 'Copied' })).not.toBeInTheDocument()
    }
  )

  it.each(['', ' \t\r\n '])('disables source copying for blank html %j in both views', async (html) => {
    const user = userEvent.setup()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    render(<HtmlArtifactView html={html} title="Preview" />)

    expect(screen.getByRole('button', { name: 'code_block.copy.source' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'html_artifacts.code' }))
    const copyButton = screen.getByRole('button', { name: 'code_block.copy.source' })
    expect(copyButton).toBeDisabled()
    await user.click(copyButton)

    expect(writeText).not.toHaveBeenCalled()
  })

  it('zooms the HTML viewport and keeps the surface fitted to the scaled content', () => {
    render(<HtmlArtifactView html="<main>Page</main>" title="Preview" />)

    const surface = screen.getByTestId('html-artifact-surface')

    const zoomLayer = screen.getByTestId('adaptive-html-zoom-layer')
    const setPreviewContentHeight = createPreviewContentHeightController()
    setPreviewContentHeight(300)

    expect(surface).toHaveStyle({ height: '300px' })

    expect(zoomLayer).toHaveStyle({ width: '100%', height: '100%', transform: 'scale(1)' })

    fireEvent.click(screen.getByRole('button', { name: 'preview.zoom_in' }))
    expect(screen.getByRole('button', { name: 'preview.reset' })).toHaveTextContent('110%')
    expect(surface).toHaveStyle({ height: '330px' })
    expect(zoomLayer).toHaveStyle({
      width: '90.9090909090909%',
      height: '90.9090909090909%',
      transform: 'scale(1.1)'
    })

    fireEvent.click(screen.getByRole('button', { name: 'preview.reset' }))
    expect(screen.getByRole('button', { name: 'preview.reset' })).toHaveTextContent('100%')
    expect(surface).toHaveStyle({ height: '300px' })
    expect(zoomLayer).toHaveStyle({ width: '100%', height: '100%', transform: 'scale(1)' })
  })
})
