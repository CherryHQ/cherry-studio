import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import '@testing-library/jest-dom/vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { FilePreviewNavigationProvider } from '@renderer/components/FilePreview'
import type * as CodeStyleModule from '@renderer/hooks/useCodeStyle'
import type { AbsoluteFilePath } from '@shared/types/file'

import MarkdownFilePreview from '../MarkdownFilePreview'

const mocks = vi.hoisted(() => ({
  readText: vi.fn()
}))

// This regression depends on the markdown renderer invoking the supplied anchor renderer;
// opt into the real shared Markdown component instead of the renderer-wide stand-in.
vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

vi.mock('@renderer/components/CodeViewer', () => ({
  default: ({ value }: { value: string }) => <pre aria-label="Code viewer">{value}</pre>
}))

vi.mock('@renderer/hooks/useCodeStyle', async (importOriginal) => ({
  ...(await importOriginal<typeof CodeStyleModule>()),
  useCodeStyle: () => ({ activeCmTheme: 'light' }),
  useCmTheme: () => 'light'
}))

vi.mock('@renderer/services/PyodideService', () => ({
  pyodideService: { runScript: vi.fn() }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

const filePath = '/tmp/workspace/docs/DESIGN.md' as AbsoluteFilePath
const workspacePath = '/tmp/workspace' as AbsoluteFilePath

function renderArtifactPreview(openFile: (path: AbsoluteFilePath) => void) {
  return render(
    <FilePreviewNavigationProvider openFile={openFile} workspacePath={workspacePath}>
      <MarkdownFilePreview
        filePath={filePath}
        fileName="DESIGN.md"
        metadata={{ size: 128, modifiedAt: 1 }}
        refreshKey={0}
        type="artifact"
      />
    </FilePreviewNavigationProvider>
  )
}

describe('MarkdownFilePreview links', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockUsePreferenceUtils.resetMocks()
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'chat.code.execution.enabled': true,
      'chat.code.execution.timeout_minutes': 1,
      'chat.code.collapsible': false,
      'chat.code.wrappable': true,
      'chat.code.image_tools': false,
      'chat.message.font_size': 14,
      'chat.code.show_line_numbers': false,
      'chat.code.editor.enabled': true,
      'chat.code.editor.autocompletion': true,
      'chat.code.editor.fold_gutter': false,
      'chat.code.editor.highlight_active_line': false,
      'chat.code.editor.keymap': false,
      'chat.code.editor.theme_light': 'auto',
      'chat.code.editor.theme_dark': 'auto'
    })
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        ipcApi: {
          request: async (route: string, input: { path: string; detectEncoding?: boolean }) => {
            if (route !== 'file.read_text' || !input.detectEncoding) throw new Error(`Unexpected request: ${route}`)
            return { ok: true, data: await mocks.readText(input.path) }
          }
        }
      }
    })
  })

  it('preserves encoded filename punctuation and source locations through preview navigation', async () => {
    mocks.readText.mockResolvedValue('[Source](./src/report%3A42.ts#L7-L9)')
    const openFile = vi.fn()
    renderArtifactPreview(openFile)
    await userEvent.click(await screen.findByRole('link', { name: 'Source' }))
    expect(openFile).toHaveBeenCalledWith('/tmp/workspace/src/report:42.ts', { line: 7, endLine: 9 })
  })

  it('opens a relative Markdown link from the workspace root through the host', async () => {
    mocks.readText.mockResolvedValue('[Design token system](./packages/ui/docs/design-token-system.md)')
    const openFile = vi.fn()
    const user = userEvent.setup()

    renderArtifactPreview(openFile)

    const link = await screen.findByRole('link', { name: 'Design token system' })
    expect(link).toHaveAttribute('href', './packages/ui/docs/design-token-system.md')

    await user.click(link)

    expect(openFile).toHaveBeenCalledWith('/tmp/workspace/packages/ui/docs/design-token-system.md')
    expect(screen.queryByText('Open external link?')).not.toBeInTheDocument()
  })

  it.each([
    { key: '{Enter}', dismissal: 'escape' },
    { key: ' ', dismissal: 'escape' },
    { key: '{Enter}', dismissal: 'close-enter' },
    { key: ' ', dismissal: 'close-space' },
    { key: '{Enter}', dismissal: 'close-pointer' }
  ])('previews a linked image with $key and $dismissal without navigating the artifact', async ({ key, dismissal }) => {
    mocks.readText.mockResolvedValue('[![diagram](images/diagram.png)](./guide.md)')
    const openFile = vi.fn()
    const user = userEvent.setup()
    renderArtifactPreview(openFile)

    const image = await screen.findByRole('button', { name: 'diagram' })
    image.focus()
    await user.keyboard(key)
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(openFile).not.toHaveBeenCalled()

    if (dismissal === 'escape') {
      await user.keyboard('{Escape}')
    } else {
      const close = screen.getByRole('button', { name: 'preview.close' })
      if (dismissal === 'close-pointer') {
        await user.click(close)
      } else {
        close.focus()
        await user.keyboard(dismissal === 'close-enter' ? '{Enter}' : ' ')
      }
    }
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(openFile).not.toHaveBeenCalled()
    await waitFor(() => expect(image).toHaveFocus())
    const link = screen.getByRole('link')
    link.focus()
    await user.keyboard('{Enter}')
    expect(openFile).toHaveBeenCalledWith('/tmp/workspace/guide.md')
  })

  it('uses the document directory for images while links keep the workspace root', async () => {
    mocks.readText.mockResolvedValue('![diagram](images/diagram.png)\n\n[Guide](./guide.md)')
    const openFile = vi.fn()
    const user = userEvent.setup()
    renderArtifactPreview(openFile)

    expect(await screen.findByRole('button', { name: 'diagram' })).toHaveAttribute(
      'src',
      'file:///tmp/workspace/docs/images/diagram.png'
    )
    await user.click(screen.getByRole('link', { name: 'Guide' }))
    expect(openFile).toHaveBeenCalledWith('/tmp/workspace/guide.md')
  })

  it('opens a Windows drive-form Markdown link through the host', async () => {
    mocks.readText.mockResolvedValue('[README](C:/Users/Alice/README.md)')
    const openFile = vi.fn()
    const user = userEvent.setup()

    renderArtifactPreview(openFile)
    await user.click(await screen.findByRole('link', { name: 'README' }))

    expect(openFile).toHaveBeenCalledWith('C:\\Users\\Alice\\README.md')
  })

  it('opens a UNC Markdown link through the host', async () => {
    mocks.readText.mockResolvedValue(String.raw`[Report](\\\\server\share\docs\report.md)`)
    const openFile = vi.fn()
    const user = userEvent.setup()

    renderArtifactPreview(openFile)
    await user.click(await screen.findByRole('link', { name: 'Report' }))

    expect(openFile).toHaveBeenCalledWith('\\\\server\\share\\docs\\report.md')
  })

  it('keeps external links out of the local file opener', async () => {
    mocks.readText.mockResolvedValue('[Cherry Studio](https://cherry-ai.com)')
    const openFile = vi.fn()

    renderArtifactPreview(openFile)

    const link = await screen.findByRole('link', { name: 'Cherry Studio' })
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noreferrer')
    expect(openFile).not.toHaveBeenCalled()
  })

  it('keeps passive fenced-code actions without chat execution or HTML artifact controls', async () => {
    mocks.readText.mockResolvedValue(
      '```python\nprint("not executed")\n```\n\n```html\n<button>Not an artifact</button>\n```'
    )

    renderArtifactPreview(vi.fn())

    const codeBlocks = await screen.findAllByLabelText('Code viewer')
    expect(codeBlocks[0]).toHaveTextContent('print("not executed")')
    expect(codeBlocks[1]).toHaveTextContent('<button>Not an artifact</button>')
    expect(await screen.findAllByRole('button', { name: 'code_block.copy.source' })).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'code_block.run' })).not.toBeInTheDocument()
  })
})
