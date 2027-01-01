import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { toast } from '@renderer/services/toast'
import { captureScrollableIframeAsBlob, captureScrollableIframeAsDataUrl } from '@renderer/utils/image'

import HtmlArtifactsPopup from '../HtmlArtifactsPopup'

const mocks = vi.hoisted(() => ({
  CodeEditor: vi.fn(({ value }: { value: string }) => (
    <div role="textbox" aria-label="HTML editor">
      {value}
    </div>
  )),
  CodeViewer: vi.fn(({ value }: { value: string }) => <pre aria-label="HTML source">{value}</pre>),
  t: (key: string) => key
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof CherryStudioUi>()),
  CodeEditor: mocks.CodeEditor
}))

vi.mock('@renderer/components/LazyCodeEditor', () => ({
  LazyCodeEditor: mocks.CodeEditor
}))

vi.mock('@renderer/components/CodeViewer', () => ({
  default: mocks.CodeViewer
}))

vi.mock('@renderer/utils/image', () => ({
  captureScrollableIframeAsBlob: vi.fn(),
  captureScrollableIframeAsDataUrl: vi.fn()
}))

vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({ activeCmTheme: 'light' }),
  useCmTheme: () => 'light'
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: mocks.t })
}))

describe('HtmlArtifactsPopup', () => {
  afterAll(() => vi.unstubAllGlobals())

  beforeEach(() => {
    vi.clearAllMocks()
    MockUsePreferenceUtils.resetMocks()
    MockUsePreferenceUtils.setPreferenceValue('chat.code.html_artifact.default_view', 'preview')
    MockUsePreferenceUtils.setPreferenceValue('chat.message.font_size', 14)
  })

  it('defers preview and copies the full document in every layout', async () => {
    const user = userEvent.setup()
    const html = '  <script>run()</script>\n'.repeat(100)
    MockUsePreferenceUtils.setPreferenceValue('chat.code.html_artifact.default_view', 'code')
    render(<HtmlArtifactsPopup open editable={false} title="Preview" html={html} onClose={vi.fn()} />)
    expect(screen.getByLabelText('HTML source').textContent).toBe(html)
    expect(screen.queryByTitle('common.html_preview')).toBeNull()
    expect(screen.queryByRole('button', { name: 'html_artifacts.capture.label' })).toBeNull()
    for (const mode of ['code', 'split', 'preview']) {
      if (mode !== 'code') {
        await user.click(screen.getByRole('radio', { name: 'html_artifacts.' + mode }))
        expect(screen.getByTitle('common.html_preview')).toHaveAttribute('sandbox', 'allow-same-origin')
      }
      expect(screen.queryByTestId('interactive-html-webview')).toBeNull()
      await navigator.clipboard.writeText('')
      await user.click(screen.getByRole('button', { name: 'code_block.copy.source' }))
      expect(await navigator.clipboard.readText()).toBe(html)
    }
  })

  it.each(['to_file', 'to_clipboard'])(
    'keeps popup %s capture inside the restricted iframe policy',
    async (destination) => {
      const user = userEvent.setup()
      render(
        <HtmlArtifactsPopup open editable={false} title="HTML Artifacts" html="<h1>Hello</h1>" onClose={vi.fn()} />
      )
      await user.click(screen.getByRole('radio', { name: 'html_artifacts.preview' }))
      await user.click(screen.getByRole('button', { name: 'html_artifacts.capture.label' }))
      await user.click(
        await screen.findByRole('menuitem', { name: new RegExp(`html_artifacts\\.capture\\.${destination}`) })
      )
      if (destination === 'to_file') {
        expect(captureScrollableIframeAsDataUrl).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            restrictToLocalResources: true
          })
        )
      } else {
        expect(captureScrollableIframeAsBlob).toHaveBeenCalledWith(
          expect.anything(),
          expect.any(Function),
          expect.objectContaining({
            restrictToLocalResources: true
          })
        )
      }
    }
  )

  it('switches to read-only source', async () => {
    const user = userEvent.setup()
    render(<HtmlArtifactsPopup open editable={false} title="HTML Artifacts" html="<h1>Hello</h1>" onClose={vi.fn()} />)

    await user.click(screen.getByRole('radio', { name: 'html_artifacts.code' }))

    expect(screen.getByLabelText('HTML source')).toHaveTextContent('<h1>Hello</h1>')
    expect(screen.queryByRole('textbox', { name: 'HTML editor' })).not.toBeInTheDocument()
  })

  it('shows the editor in code mode when editing is allowed', async () => {
    const user = userEvent.setup()
    render(
      <HtmlArtifactsPopup
        open
        editable
        title="HTML Artifacts"
        html="<h1>Hello</h1>"
        onClose={vi.fn()}
        onSave={vi.fn()}
      />
    )

    await user.click(screen.getByRole('radio', { name: 'html_artifacts.code' }))

    expect(screen.getByRole('textbox', { name: 'HTML editor' })).toHaveTextContent('<h1>Hello</h1>')
    expect(screen.queryByLabelText('HTML source')).not.toBeInTheDocument()
  })

  it('saves the preview PNG and dismisses the capture menu', async () => {
    const saveImage = vi.fn()
    vi.stubGlobal('api', { file: { saveImage } })
    const png = 'data:image/png;base64,AAAA'
    vi.mocked(captureScrollableIframeAsDataUrl).mockResolvedValue(png)
    const user = userEvent.setup()
    render(<HtmlArtifactsPopup open editable={false} title="HTML Artifacts" html="<h1>Hello</h1>" onClose={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'html_artifacts.capture.label' }))
    await user.click(await screen.findByRole('menuitem', { name: /html_artifacts\.capture\.to_file/ }))

    expect(saveImage).toHaveBeenCalledExactlyOnceWith('html-artifact', png)
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.queryByRole('menuitem', { name: /html_artifacts\.capture\.to_file/ })).not.toBeInTheDocument()
  })

  it('copies a PNG from split view independently of source copying', async () => {
    const user = userEvent.setup()
    const png = new Blob(['image'], { type: 'image/png' })
    vi.mocked(captureScrollableIframeAsBlob).mockImplementation(async (ref, callback) => {
      if (ref.current) await callback(png)
      return Boolean(ref.current)
    })
    vi.stubGlobal(
      'ClipboardItem',
      class {
        constructor(readonly data: Record<string, Blob>) {}
      }
    )
    const write = vi.spyOn(navigator.clipboard, 'write').mockResolvedValue(undefined)
    render(<HtmlArtifactsPopup open editable={false} title="HTML Artifacts" html="<p>Test</p>" onClose={vi.fn()} />)
    await user.click(screen.getByRole('radio', { name: 'html_artifacts.split' }))
    screen.getByRole('button', { name: 'html_artifacts.capture.label' }).focus()
    await user.keyboard('{ArrowDown}')
    await user.click(await screen.findByRole('menuitem', { name: /html_artifacts\.capture\.to_clipboard/ }))
    expect(write).toHaveBeenCalledExactlyOnceWith([{ data: { 'image/png': png } }])
    expect(toast.success).toHaveBeenCalledWith('message.copy.success')
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('shows failure feedback instead of silently skipping saveImage when file capture returns empty', async () => {
    const saveImage = vi.fn()
    vi.stubGlobal('api', { file: { saveImage } })
    vi.mocked(captureScrollableIframeAsDataUrl).mockResolvedValueOnce(undefined)
    const user = userEvent.setup()
    render(<HtmlArtifactsPopup open editable={false} title="HTML Artifacts" html="<h1>Hello</h1>" onClose={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'html_artifacts.capture.label' }))
    await user.click(await screen.findByRole('menuitem', { name: /html_artifacts\.capture\.to_file/ }))

    expect(saveImage).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('html_artifacts.capture.failed')
  })

  it('reports unsupported embedded content when restricted file capture rejects a nested iframe', async () => {
    const saveImage = vi.fn()
    vi.stubGlobal('api', { file: { saveImage } })
    vi.mocked(captureScrollableIframeAsDataUrl).mockImplementationOnce(async (_ref, options) => {
      options?.onRestrictedRejection?.('nested-frame-or-shadow-root')
      return undefined
    })
    const user = userEvent.setup()
    render(
      <HtmlArtifactsPopup
        open
        editable={false}
        title="HTML Artifacts"
        html={'<div><p>Report</p><iframe srcdoc="card"></iframe></div>'}
        onClose={vi.fn()}
      />
    )
    await user.click(screen.getByRole('button', { name: 'html_artifacts.capture.label' }))
    await user.click(await screen.findByRole('menuitem', { name: /html_artifacts\.capture\.to_file/ }))

    expect(saveImage).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('html_artifacts.capture.unsupported_embedded_content')
  })

  it('shows failure feedback when file capture throws', async () => {
    const saveImage = vi.fn()
    vi.stubGlobal('api', { file: { saveImage } })
    vi.mocked(captureScrollableIframeAsDataUrl).mockRejectedValueOnce(new Error('boom'))
    const user = userEvent.setup()
    render(<HtmlArtifactsPopup open editable={false} title="HTML Artifacts" html="<h1>Hello</h1>" onClose={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'html_artifacts.capture.label' }))
    await user.click(await screen.findByRole('menuitem', { name: /html_artifacts\.capture\.to_file/ }))

    expect(saveImage).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('html_artifacts.capture.failed')
  })

  it('shows failure feedback when clipboard capture yields no callback, null blob, restricted rejection, or write error', async () => {
    const user = userEvent.setup()
    vi.mocked(captureScrollableIframeAsBlob).mockResolvedValueOnce(false)
    render(<HtmlArtifactsPopup open editable={false} title="HTML Artifacts" html="<p>Test</p>" onClose={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'html_artifacts.capture.label' }))
    await user.click(await screen.findByRole('menuitem', { name: /html_artifacts\.capture\.to_clipboard/ }))
    expect(toast.error).toHaveBeenCalledWith('html_artifacts.capture.failed')
    expect(toast.success).not.toHaveBeenCalled()

    vi.clearAllMocks()
    vi.mocked(captureScrollableIframeAsBlob).mockImplementationOnce(async (_ref, _callback, options) => {
      options?.onRestrictedRejection?.('nested-frame-or-shadow-root')
      return false
    })
    await user.click(screen.getByRole('button', { name: 'html_artifacts.capture.label' }))
    await user.click(await screen.findByRole('menuitem', { name: /html_artifacts\.capture\.to_clipboard/ }))
    expect(toast.error).toHaveBeenCalledWith('html_artifacts.capture.unsupported_embedded_content')
    expect(toast.success).not.toHaveBeenCalled()

    vi.clearAllMocks()
    vi.mocked(captureScrollableIframeAsBlob).mockImplementationOnce(async (_ref, callback) => {
      await callback(null)
      return false
    })
    await user.click(screen.getByRole('button', { name: 'html_artifacts.capture.label' }))
    await user.click(await screen.findByRole('menuitem', { name: /html_artifacts\.capture\.to_clipboard/ }))
    expect(toast.error).toHaveBeenCalledWith('html_artifacts.capture.failed')
    expect(toast.success).not.toHaveBeenCalled()

    vi.clearAllMocks()
    vi.stubGlobal(
      'ClipboardItem',
      class {
        constructor(readonly data: Record<string, Blob>) {}
      }
    )
    vi.spyOn(navigator.clipboard, 'write').mockRejectedValueOnce(new Error('clipboard denied'))
    vi.mocked(captureScrollableIframeAsBlob).mockImplementationOnce(async (_ref, callback) => {
      await callback(new Blob(['image'], { type: 'image/png' }))
      return true
    })
    await user.click(screen.getByRole('button', { name: 'html_artifacts.capture.label' }))
    await user.click(await screen.findByRole('menuitem', { name: /html_artifacts\.capture\.to_clipboard/ }))
    expect(toast.error).toHaveBeenCalledWith('html_artifacts.capture.failed')
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('renders a script-less frame and keeps capture available for an inert fragment', () => {
    render(
      <HtmlArtifactsPopup
        open
        editable={false}
        title="HTML Artifacts"
        html="<div><h2>Hello</h2></div>"
        onClose={vi.fn()}
      />
    )

    const iframe = screen.getByTitle('common.html_preview')
    expect(iframe).toHaveAttribute('sandbox', 'allow-same-origin')
    expect(screen.queryByTestId('interactive-html-webview')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'html_artifacts.capture.label' })).toBeInTheDocument()
  })

  it('still honors an explicit canCapturePreview={false} on the default preview path', () => {
    render(
      <HtmlArtifactsPopup
        open
        editable={false}
        title="HTML Artifacts"
        html="<div><h2>Hello</h2></div>"
        canCapturePreview={false}
        onClose={vi.fn()}
      />
    )

    expect(screen.getByTitle('common.html_preview')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'html_artifacts.capture.label' })).not.toBeInTheDocument()
  })

  it('opens active fragments static by default and only runs them via the explicit action', async () => {
    const user = userEvent.setup()
    render(
      <HtmlArtifactsPopup
        open
        editable={false}
        title="HTML Artifacts"
        html={'<div><canvas id="c"></canvas><script>parent.api.fs.readText("/etc/hosts")</script></div>'}
        onClose={vi.fn()}
      />
    )

    // Security default: script-less frame, no webview, capture still available.
    const iframe = screen.getByTitle('common.html_preview')
    expect(iframe).toHaveAttribute('sandbox', 'allow-same-origin')
    expect(iframe?.getAttribute('sandbox')).not.toContain('allow-scripts')
    expect(screen.queryByTestId('interactive-html-webview')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'html_artifacts.interactive_preview.action' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'html_artifacts.interactive_preview.action' }))

    const webview = screen.getByTestId('interactive-html-webview')
    expect(webview).toHaveAttribute('partition', 'html-artifact-preview')
    expect(screen.queryByTitle('common.html_preview')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'html_artifacts.capture.label' })).not.toBeInTheDocument()
  })

  it('revokes authorization synchronously when the html changes mid-popup', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <HtmlArtifactsPopup
        open
        editable={false}
        title="HTML Artifacts"
        html={'<!doctype html><html><body><script>first()</script></body></html>'}
        onClose={vi.fn()}
      />
    )

    await user.click(screen.getByRole('button', { name: 'html_artifacts.interactive_preview.action' }))
    expect(screen.getByTestId('interactive-html-webview')).toBeInTheDocument()

    // Streamed bytes arrive: the new active html must NOT inherit the run action —
    // the same render that sees the new html must be back on the static tier.
    rerender(
      <HtmlArtifactsPopup
        open
        editable={false}
        title="HTML Artifacts"
        html={'<!doctype html><html><body><script>second()</script></body></html>'}
        onClose={vi.fn()}
      />
    )

    expect(screen.getByTitle('common.html_preview')).toHaveAttribute('sandbox', 'allow-same-origin')
    expect(screen.queryByTestId('interactive-html-webview')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'html_artifacts.interactive_preview.action' })).toBeInTheDocument()
  })

  it('keeps script-bearing documents static until the explicit action, then isolates them', async () => {
    const user = userEvent.setup()
    render(
      <HtmlArtifactsPopup
        open
        editable={false}
        title="HTML Artifacts"
        html={'<!doctype html><html><body><script>parent.api.fs.readText("/etc/hosts")</script></body></html>'}
        onClose={vi.fn()}
      />
    )

    expect(screen.getByTitle('common.html_preview')).toHaveAttribute('sandbox', 'allow-same-origin')
    expect(screen.queryByTestId('interactive-html-webview')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'html_artifacts.interactive_preview.action' }))

    expect(screen.getByTestId('interactive-html-webview')).toHaveAttribute('partition', 'html-artifact-preview')
    expect(screen.queryByTitle('common.html_preview')).not.toBeInTheDocument()
  })
})
