import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { type CanonicalToolCall, type GenericToolCall } from '@cherrystudio/agent-runtime/tools'
import zhCnLocale from '@renderer/i18n/locales/zh-cn.json'

import { AgentToolCallCard } from '../AgentToolCallCard'
import { presentGenericTool } from '../GenericTool'
import { resolveCanonicalToolPresentation } from '../toolRendererRegistry'

const mockMessageListActions = vi.hoisted(() => vi.fn())
const mockTranslate = vi.hoisted(() => vi.fn((key: string) => key))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockTranslate }) }))
vi.mock('@cherrystudio/ui', () => vi.importActual('@cherrystudio/ui'))
vi.mock('../../../MessageListProvider', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useOptionalMessageListActions: () => mockMessageListActions()
}))

vi.mock('../AgentFileDiffView', () => ({
  AgentFileDiffView: ({ hunks }: { hunks: { newString: string }[] }) => (
    <pre data-testid="agent-file-diff">{hunks.map((hunk) => hunk.newString).join('\n')}</pre>
  )
}))

function Tool({ tool }: { tool: GenericToolCall }) {
  const presentation = presentGenericTool({ tool })
  return (
    <>
      {presentation.header}
      {presentation.headerTrailing}
      {presentation.renderBody?.()}
    </>
  )
}

describe('GenericTool', () => {
  afterEach(() => {
    mockMessageListActions.mockReset()
  })

  const update = { type: 'diff', path: '/work/shared.ts', oldText: 'before', newText: 'after' } as const
  const overwrite = { type: 'diff', path: '/work/existing.ts', changeKind: 'unknown', newText: 'unverified' } as const

  it.each([4, 2])(
    'lists each path once and limits diff actions to verified changes in Edit %i files',
    async (count) => {
      const user = userEvent.setup()
      const openDiffReview = vi.fn()
      mockMessageListActions.mockReturnValue({ openDiffReview, openPath: vi.fn() })
      const nested = { ...update, path: '/work/src/shared.ts' }
      const deleted = { ...update, path: '/work/removed-in-patch.ts', changeKind: 'deleted', newText: '' } as const
      const blocks = count === 4 ? [update, nested, deleted, overwrite] : [update, overwrite]
      const files = blocks.map((block) => block.path)
      const title = `Edit ${count} files`
      const tool: GenericToolCall = {
        kind: 'generic',
        name: 'fileChange',
        title,
        category: 'file',
        args: { files },
        locations: files.map((path) => ({ path: count === 2 ? ` ${path} ` : path })),
        blocks
      }
      render(<AgentToolCallCard toolCallId="patch" toolName="fileChange" status="done" canonicalTool={tool} />)

      expect(screen.queryByTestId('open-tool-diff-patch')).not.toBeInTheDocument()
      await user.click(screen.getByText(title))
      expect(screen.getAllByRole('link', { name: overwrite.path })).toHaveLength(1)
      expect(screen.getAllByText(/^\/work\//).map((node) => node.textContent)).toEqual(files)
      expect(screen.queryByText('message.tools.sections.input')).not.toBeInTheDocument()
      expect(screen.queryByTestId('agent-file-diff')).not.toBeInTheDocument()
      const buttons = screen.getAllByTestId('open-tool-diff-patch')
      expect(buttons.map((button) => button.textContent)).toEqual(count === 4 ? ['+1−1', '+1−1', '−1'] : ['+1−1'])
      for (const button of buttons) await user.click(button)
      expect(openDiffReview.mock.calls.map(([request]) => request.filePath)).toEqual(files.slice(0, -1))
    }
  )

  it.each([true, false])('keeps one overwrite link and suppresses conflicting hunks with locations=%s', (locations) => {
    mockMessageListActions.mockReturnValue({ openPath: vi.fn() })
    render(
      <Tool
        tool={{
          kind: 'generic',
          title: 'Edit files',
          locations: locations ? [{ path: overwrite.path }, { path: overwrite.path, line: 7 }] : undefined,
          blocks: [{ ...update, path: overwrite.path }, overwrite, overwrite]
        }}
      />
    )
    expect(screen.getAllByRole('link', { name: overwrite.path })).toHaveLength(1)
    if (locations) expect(screen.getByText(':7')).toBeVisible()
    expect(screen.queryByTestId('agent-file-diff')).not.toBeInTheDocument()
  })

  it('shows both verified hunks under one path without a review panel', () => {
    render(
      <Tool
        tool={{
          kind: 'generic',
          title: 'Edit files',
          locations: [{ path: update.path }],
          blocks: [update, { ...update, newText: 'second' }]
        }}
      />
    )
    expect(screen.getAllByText(update.path)).toHaveLength(1)
    expect(screen.getByText('after')).toBeVisible()
    expect(screen.getByText('second')).toBeVisible()
  })

  it.each(['command', 'CommandLine', 'cmd'])('shows the command from %s and working directory', async (key) => {
    render(
      <Tool
        tool={{
          kind: 'generic',
          title: 'Run workspace check',
          category: 'shell',
          args: { [key]: 'git status --short', cwd: '/work/project' }
        }}
      />
    )
    const commandSection = screen.getByText('message.tools.sections.command').parentElement
    await waitFor(() => expect(commandSection).toHaveTextContent('git status --short'))
    expect(screen.getByText('/work/project')).toBeInTheDocument()
  })

  it('keeps the tool card usable across canonical tool updates without externalTool wrappers', () => {
    const { rerender } = render(<AgentToolCallCard toolCallId="call-1" toolName="Tool" />)

    const firstCanonical: GenericToolCall = { kind: 'generic', title: 'Read report', category: 'file' }
    rerender(<AgentToolCallCard toolCallId="call-1" toolName="read_file" canonicalTool={firstCanonical} />)
    expect(screen.getByText('Read report')).toBeInTheDocument()

    const nextCanonical: GenericToolCall = { kind: 'generic', title: 'List workspace', category: 'search' }
    rerender(<AgentToolCallCard toolCallId="call-1" toolName="list_dir" canonicalTool={nextCanonical} />)
    expect(screen.getByText('List workspace')).toBeInTheDocument()
  })

  it('renders readable titles and nullable locations', () => {
    render(
      <Tool
        tool={{
          kind: 'generic',
          name: 'read_file',
          title: 'Read report',
          locations: [
            { path: '/report.txt', line: null },
            { path: '/other.txt', line: 7 }
          ]
        }}
      />
    )
    expect(screen.getByText('Read report')).toBeInTheDocument()
    expect(screen.queryByText('read_file')).not.toBeInTheDocument()
    expect(screen.getByText('/report.txt')).toBeInTheDocument()
    expect(screen.getByText(':7')).toBeInTheDocument()
    expect(screen.queryByText(':null')).not.toBeInTheDocument()
  })

  it('renders updated terminal output blocks cleanly', async () => {
    const baseTool: GenericToolCall = {
      kind: 'generic',
      title: 'Run checks',
      category: 'shell',
      blocks: [{ type: 'terminal', terminalId: 'term', output: 'checking' }]
    }
    const { rerender } = render(<Tool tool={baseTool} />)
    expect(await screen.findByText('checking')).toBeInTheDocument()

    rerender(
      <Tool
        tool={{
          ...baseTool,
          status: 'completed',
          blocks: [{ type: 'terminal', terminalId: 'term', output: 'checking\ndone', exitCode: 0 }]
        }}
      />
    )
    expect(await screen.findByText(/checking\s+done/)).toBeInTheDocument()
    expect(screen.getByText('message.tools.sections.exitCode: 0')).toBeInTheDocument()
  })

  it('prefers canonical terminal output and renders exitCode, signal, and truncated badges for shell tools', async () => {
    const CanonicalShell = ({ canonical, output }: { canonical: CanonicalToolCall; output?: unknown }) => {
      const presentation = resolveCanonicalToolPresentation(canonical, { output })
      return (
        <>
          {presentation.header}
          {presentation.headerTrailing}
          {presentation.renderBody?.()}
        </>
      )
    }

    const streamingCanonical: CanonicalToolCall = {
      kind: 'shell',
      command: 'pnpm test',
      terminal: { id: 't1', output: 'line 1\n', truncated: false }
    }
    const { container, rerender } = render(<CanonicalShell canonical={streamingCanonical} output="" />)
    await waitFor(() => expect(container).toHaveTextContent('line 1'))

    const completedCanonical: CanonicalToolCall = {
      kind: 'shell',
      command: 'pnpm test',
      terminal: { id: 't1', output: 'done\n', exitCode: 1, signal: 'SIGTERM', truncated: true }
    }
    rerender(<CanonicalShell canonical={completedCanonical} output={[{ type: 'terminal', terminalId: 't1' }]} />)
    await waitFor(() => expect(container).toHaveTextContent('done'))
    expect(screen.getByText('message.tools.sections.exitCode: 1')).toBeInTheDocument()
    expect(screen.getByText('message.tools.sections.signal: SIGTERM')).toBeInTheDocument()
    expect(screen.getByText('error.truncatedBadge')).toBeInTheDocument()
    expect(screen.queryByText(/terminalId/)).not.toBeInTheDocument()
  })

  it('renders localized terminal exitCode, signal, and truncated badges in non-English locales', () => {
    const translations = zhCnLocale as Record<string, string>
    mockTranslate.mockImplementation((key: string) => translations[key] ?? key)
    try {
      const CanonicalShell = ({ canonical, output }: { canonical: CanonicalToolCall; output?: unknown }) => {
        const presentation = resolveCanonicalToolPresentation(canonical, { output })
        return (
          <>
            {presentation.header}
            {presentation.headerTrailing}
            {presentation.renderBody?.()}
          </>
        )
      }

      render(
        <CanonicalShell
          canonical={{
            kind: 'shell',
            command: 'pnpm test',
            terminal: { id: 't1', output: 'done\n', exitCode: 1, signal: 'SIGTERM', truncated: true }
          }}
          output={[{ type: 'terminal', terminalId: 't1' }]}
        />
      )

      expect(screen.getByText('退出码: 1')).toBeInTheDocument()
      expect(screen.getByText('信号: SIGTERM')).toBeInTheDocument()
      expect(screen.getByText('已截断')).toBeInTheDocument()
    } finally {
      mockTranslate.mockImplementation((key: string) => key)
    }
  })
})
