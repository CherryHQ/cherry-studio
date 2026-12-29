import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { RefObject } from 'react'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import type { BasicPreviewHandles } from '@renderer/components/Preview/types'

import { CodeBlockView } from '../CodeBlockView'
import { CodeBlockWrapLinesContext } from '../wrapLinesContext'

const mocks = vi.hoisted(() => ({
  CodeEditor: vi.fn(({ value }: { value: string }) => (
    <div role="textbox" aria-label="Code editor">
      {value}
    </div>
  )),
  CodeViewer: vi.fn(({ value, wrapped }: { value: string; wrapped?: boolean }) => (
    <pre aria-label="Code viewer" data-wrapped={wrapped ? 'true' : 'false'}>
      {value}
    </pre>
  )),
  mermaidDialog: vi.fn(),
  runScript: vi.fn(),
  terminal: null as { canRunCommand: boolean; runCommand: ReturnType<typeof vi.fn> } | null,
  t: (key: string) => key,
  writeText: vi.fn()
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

vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({ isCodeThemeDark: false }),
  useCmTheme: () => 'light'
}))

vi.mock('@renderer/services/PyodideService', () => ({
  pyodideService: {
    runScript: mocks.runScript
  }
}))

vi.mock('@renderer/components/terminal/TerminalResourcesProvider', () => ({
  useOptionalTerminalResources: () => mocks.terminal
}))

vi.mock('@renderer/components/Preview/MermaidPreview', () => ({
  default: ({ children, ref }: { children: string; ref?: RefObject<BasicPreviewHandles | null> }) => {
    if (ref) {
      ref.current = {
        pan: vi.fn(),
        zoom: vi.fn(),
        copy: vi.fn(),
        download: vi.fn(),
        dialog: mocks.mermaidDialog
      }
    }
    return <div data-testid="mermaid-preview">{children}</div>
  }
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: mocks.t })
}))

describe('CodeBlockView', () => {
  it('keeps the sticky toolbar attached to the message scroll container', () => {
    render(
      <CodeBlockView language="javascript" editable={false}>
        const value = 1
      </CodeBlockView>
    )

    const codeBlock = screen.getByLabelText('Code viewer').closest('[data-ui~="part:code-block"]')

    expect(codeBlock).toHaveClass('overflow-clip')
    expect(codeBlock).not.toHaveClass('overflow-hidden')
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.terminal = null
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: mocks.writeText }
    })
    MockUsePreferenceUtils.resetMocks()
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'chat.code.execution.enabled': false,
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
  })

  it('opens the editor only after requesting editing and can return to reading', async () => {
    const user = userEvent.setup()
    render(
      <CodeBlockView language="javascript" editable onSave={vi.fn()}>
        const value = 1
      </CodeBlockView>
    )

    expect(screen.queryByRole('textbox', { name: 'Code editor' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'code_block.edit.label' }))
    expect(screen.getByRole('textbox', { name: 'Code editor' })).toHaveTextContent('const value = 1')
    expect(screen.getByRole('textbox', { name: 'Code editor' }).closest('[data-ui~="part:code-block"]')).not.toBeNull()
    expect(screen.queryByLabelText('Code viewer')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'preview.label' }))
    expect(screen.getByLabelText('Code viewer')).toHaveTextContent('const value = 1')
  })

  it('shows mermaid source instead of rendering when auto-render is disabled', () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.code.mermaid.auto_render', false)
    render(<CodeBlockView language="mermaid">{'graph TD; A-->B'}</CodeBlockView>)

    expect(screen.getByLabelText('Code viewer')).toHaveTextContent('graph TD; A-->B')
  })

  it('keeps a manual edit choice when the preference changes after mounting', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<CodeBlockView language="mermaid">{'graph TD; A-->B'}</CodeBlockView>)
    expect(screen.queryByLabelText('Code viewer')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'code_block.edit.label' }))
    expect(screen.getByRole('textbox', { name: 'Code editor' })).toBeInTheDocument()
    MockUsePreferenceUtils.setPreferenceValue('chat.code.mermaid.auto_render', false)
    rerender(<CodeBlockView language="mermaid">{'graph TD; A-->B'}</CodeBlockView>)
    expect(screen.getByRole('textbox', { name: 'Code editor' })).toBeInTheDocument()
  })

  it('resolves source mode when a streamed language label becomes Mermaid', () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.code.mermaid.auto_render', false)
    const { rerender } = render(
      <CodeBlockView language="mer" isStreaming>
        {'graph TD; A-->B'}
      </CodeBlockView>
    )
    rerender(
      <CodeBlockView language="mermaid" isStreaming>
        {'graph TD; A-->B'}
      </CodeBlockView>
    )
    expect(screen.getByLabelText('Code viewer')).toHaveTextContent('graph TD; A-->B')
  })

  it('preserves a manual edit choice when the streamed language changes', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('chat.code.mermaid.auto_render', false)
    const { rerender } = render(<CodeBlockView language="mer">{'graph TD; A-->B'}</CodeBlockView>)
    await user.click(screen.getByRole('button', { name: 'code_block.edit.label' }))
    rerender(<CodeBlockView language="mermaid">{'graph TD; A-->B'}</CodeBlockView>)
    expect(screen.getByRole('textbox', { name: 'Code editor' })).toBeInTheDocument()
  })

  it('falls back to the read-only viewer when the editor fails to render', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const renderEditor = mocks.CodeEditor.getMockImplementation()
    // React retries a failed concurrent render once, so the editor must keep throwing.
    mocks.CodeEditor.mockImplementation(() => {
      throw new Error('editor crashed')
    })
    onTestFinished(() => {
      mocks.CodeEditor.mockImplementation(renderEditor!)
      vi.mocked(console.error).mockRestore()
    })
    const user = userEvent.setup()
    render(
      <CodeBlockView language="javascript" editable onSave={vi.fn()}>
        const value = 1
      </CodeBlockView>
    )

    await user.click(screen.getByRole('button', { name: 'code_block.edit.label' }))

    expect(screen.getByLabelText('Code viewer')).toHaveTextContent('const value = 1')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('renders display-only code without a toolbar', () => {
    render(
      <CodeBlockView language="html" editable={false} isStreaming maxHeight={350} showToolbar={false}>
        {'<h1>Hello</h1>'}
      </CodeBlockView>
    )

    expect(screen.getByLabelText('Code viewer')).toHaveTextContent('<h1>Hello</h1>')
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it.each([true, false])('keeps streaming code readable with collapsible=%s', (collapsible) => {
    MockUsePreferenceUtils.setPreferenceValue('chat.code.collapsible', collapsible)
    render(
      <CodeBlockView language="javascript" editable isStreaming>
        const value = 1
      </CodeBlockView>
    )
    expect(screen.getByLabelText('Code viewer')).toHaveTextContent('const value = 1')
    expect(screen.queryByRole('textbox', { name: 'Code editor' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'code_block.edit.label' })).not.toBeInTheDocument()
  })

  it('keeps the same viewer while streaming settles and makes editing available', () => {
    const { rerender } = render(
      <CodeBlockView language="javascript" editable isStreaming>
        const value =
      </CodeBlockView>
    )
    const viewer = screen.getByLabelText('Code viewer')

    expect(screen.queryByRole('button', { name: 'code_block.edit.label' })).not.toBeInTheDocument()

    rerender(
      <CodeBlockView language="javascript" editable>
        const value = 1
      </CodeBlockView>
    )

    expect(screen.getByLabelText('Code viewer')).toBe(viewer)
    expect(screen.getByRole('button', { name: 'code_block.edit.label' })).toBeInTheDocument()
    expect(viewer).toHaveTextContent('const value = 1')
  })

  it('keeps toolbar actions mounted and copies the latest streamed source', async () => {
    const user = userEvent.setup()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: mocks.writeText }
    })
    const { rerender } = render(
      <CodeBlockView language="javascript" editable isStreaming>
        const value =
      </CodeBlockView>
    )
    const copyButton = screen.getByRole('button', { name: 'code_block.copy.source' })

    rerender(
      <CodeBlockView language="javascript" editable isStreaming>
        const value = 1
      </CodeBlockView>
    )

    expect(screen.getByRole('button', { name: 'code_block.copy.source' })).toBe(copyButton)
    await user.click(copyButton)
    expect(mocks.writeText).toHaveBeenCalledWith('const value = 1')
  })

  it('runs Python and displays the execution result', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'chat.code.execution.enabled': true,
      'chat.code.wrappable': false
    })
    mocks.runScript.mockResolvedValue({ text: 'completed' })
    render(<CodeBlockView language="python">print(42)</CodeBlockView>)

    await user.click(screen.getByRole('button', { name: 'code_block.run' }))

    expect(mocks.runScript).toHaveBeenCalledWith('print(42)', {}, 60_000)
    expect(await screen.findByText('completed')).toBeInTheDocument()
  })

  it('hides the wrap toggle when wrap is forced even if chat wrap is on', () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'chat.code.wrappable': true,
      'chat.code.editor.enabled': false
    })

    render(
      <CodeBlockWrapLinesContext value={true}>
        <CodeBlockView language="javascript" editable={false}>
          const token = 'short'
        </CodeBlockView>
      </CodeBlockWrapLinesContext>
    )

    expect(screen.queryByRole('button', { name: 'code_block.wrap.off' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'code_block.wrap.on' })).not.toBeInTheDocument()
  })

  it('keeps the wrap toggle in ordinary chat when wrap is not forced', () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.code.editor.enabled', false)

    render(
      <CodeBlockView language="javascript" editable={false}>
        const token = 'short'
      </CodeBlockView>
    )

    expect(screen.getByRole('button', { name: 'code_block.wrap.off' })).toBeInTheDocument()
  })

  it('keeps passive tools while suppressing Python execution when execution is not allowed', () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.code.execution.enabled', true)

    render(
      <CodeBlockView language="python" editable={false} allowExecution={false}>
        print(42)
      </CodeBlockView>
    )

    expect(screen.getByRole('button', { name: 'code_block.copy.source' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'code_block.run' })).not.toBeInTheDocument()
  })

  it('exposes PlantUML source and switches back to the default preview when requested', async () => {
    const user = userEvent.setup()
    render(
      <CodeBlockView language="plantuml" editable={false}>
        {'@startuml\nAlice -> Bob\n@enduml'}
      </CodeBlockView>
    )

    await user.click(screen.getByRole('button', { name: 'preview.source' }))
    expect(screen.getByLabelText('Code viewer')).toHaveTextContent('Alice -> Bob')
    await user.click(screen.getByRole('button', { name: 'preview.label' }))
    expect(screen.queryByLabelText('Code viewer')).not.toBeInTheDocument()
  })

  it('shows PlantUML source during streaming and opens preview when it finishes', () => {
    const { rerender } = render(
      <CodeBlockView language="plaintext" editable isStreaming>
        {'@startuml'}
      </CodeBlockView>
    )

    rerender(
      <CodeBlockView language="plantuml" editable isStreaming>
        {'@startuml\nAlice -> Bob\n@enduml'}
      </CodeBlockView>
    )

    expect(screen.getByLabelText('Code viewer')).toHaveTextContent('Alice -> Bob')

    rerender(
      <CodeBlockView language="plantuml" editable>
        {'@startuml\nAlice -> Bob\n@enduml'}
      </CodeBlockView>
    )
    expect(screen.queryByLabelText('Code viewer')).not.toBeInTheDocument()
  })

  it('exposes the preview dialog action for rendered diagrams even when image tools are off', async () => {
    const user = userEvent.setup()
    render(
      <CodeBlockView language="mermaid" editable={false}>
        {'flowchart LR\nA-->B'}
      </CodeBlockView>
    )

    await screen.findByTestId('mermaid-preview')
    const dialogButton = screen.getByRole('button', { name: 'preview.dialog' })
    await user.click(dialogButton)
    expect(mocks.mermaidDialog).toHaveBeenCalledOnce()

    // Switching to source hides the diagram-only preview dialog button.
    await user.click(screen.getByRole('button', { name: 'preview.source' }))
    expect(screen.queryByRole('button', { name: 'preview.dialog' })).not.toBeInTheDocument()
  })

  it('omits the preview dialog action for ordinary code blocks', () => {
    render(
      <CodeBlockView language="javascript" editable={false}>
        const value = 1
      </CodeBlockView>
    )

    expect(screen.queryByRole('button', { name: 'preview.dialog' })).not.toBeInTheDocument()
  })

  it('shows a direct Run in Terminal toolbar button for shell code blocks in Agent sessions and runs the command', async () => {
    const user = userEvent.setup()
    const runCommand = vi.fn().mockResolvedValue(true)
    mocks.terminal = { canRunCommand: true, runCommand }

    render(
      <CodeBlockView language="bash" editable={false}>
        {'gh workflow run preview-release.yml \\\n  --ref main'}
      </CodeBlockView>
    )

    const runButton = screen.getByRole('button', { name: 'code_block.run_in_terminal' })
    expect(runButton).toBeInTheDocument()
    // Remains directly visible on the toolbar rather than collapsing behind the More overflow button.
    expect(screen.queryByRole('button', { name: 'code_block.more' })).not.toBeInTheDocument()

    await user.click(runButton)
    expect(runCommand).toHaveBeenCalledWith('gh workflow run preview-release.yml \\\n  --ref main', {
      language: 'bash'
    })
  })

  it('supports powershell, pwsh, zsh, sh, shell, cmd, and bat blocks in Agent sessions', () => {
    mocks.terminal = { canRunCommand: true, runCommand: vi.fn().mockResolvedValue(true) }

    for (const lang of ['sh', 'shell', 'zsh', 'powershell', 'pwsh', 'cmd', 'bat']) {
      const { unmount } = render(
        <CodeBlockView language={lang} editable={false}>
          echo hello
        </CodeBlockView>
      )
      expect(screen.getByRole('button', { name: 'code_block.run_in_terminal' })).toBeInTheDocument()
      unmount()
    }
  })

  it('hides Run in Terminal outside Agent terminal context, during streaming, when execution is disallowed, for empty blocks, or for non-shell languages', () => {
    const { rerender } = render(
      <CodeBlockView language="bash" editable={false}>
        echo hello
      </CodeBlockView>
    )
    expect(screen.queryByRole('button', { name: 'code_block.run_in_terminal' })).not.toBeInTheDocument()

    mocks.terminal = { canRunCommand: false, runCommand: vi.fn() }
    rerender(
      <CodeBlockView language="bash" editable={false}>
        echo hello
      </CodeBlockView>
    )
    expect(screen.queryByRole('button', { name: 'code_block.run_in_terminal' })).not.toBeInTheDocument()

    mocks.terminal = { canRunCommand: true, runCommand: vi.fn() }
    rerender(
      <CodeBlockView language="bash" editable={false} isStreaming>
        echo hello
      </CodeBlockView>
    )
    expect(screen.queryByRole('button', { name: 'code_block.run_in_terminal' })).not.toBeInTheDocument()

    rerender(
      <CodeBlockView language="bash" editable={false} allowExecution={false}>
        echo hello
      </CodeBlockView>
    )
    expect(screen.queryByRole('button', { name: 'code_block.run_in_terminal' })).not.toBeInTheDocument()

    rerender(
      <CodeBlockView language="bash" editable={false}>
        {'   \n  '}
      </CodeBlockView>
    )
    expect(screen.queryByRole('button', { name: 'code_block.run_in_terminal' })).not.toBeInTheDocument()

    rerender(
      <CodeBlockView language="javascript" editable={false}>
        console.log(1)
      </CodeBlockView>
    )
    expect(screen.queryByRole('button', { name: 'code_block.run_in_terminal' })).not.toBeInTheDocument()
  })
})
