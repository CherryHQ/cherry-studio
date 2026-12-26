import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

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
  useOptionalMessageFileActions: () => mockMessageListActions(),
  useOptionalMessageListActions: () => mockMessageListActions()
}))

vi.mock('@renderer/components/diff/StyledDiffView', () => ({
  StyledDiffView: ({ source }: { source: { hunks: { oldString?: string }[] } }) => (
    <pre>{source.hunks[0].oldString}</pre>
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
  describe('generic file changes', () => {
    const path = '/tmp/deleted.ts'
    const deleted = { type: 'diff', path, changeKind: 'deleted', oldText: 'const removed = 1', newText: '' } as const

    async function expandChange(tool: Partial<GenericToolCall>) {
      const user = userEvent.setup()
      const actions = { openArtifactFile: vi.fn(), openPath: vi.fn(), openDiffReview: vi.fn() }
      mockMessageListActions.mockReturnValue(actions)
      const canonicalTool: GenericToolCall = {
        kind: 'generic',
        name: 'fileChange',
        category: 'file',
        title: path,
        locations: [{ path }],
        blocks: [deleted],
        ...tool
      }
      render(<AgentToolCallCard toolName="fileChange" toolCallId="patch" status="done" canonicalTool={canonicalTool} />)
      await user.click(screen.getByText(canonicalTool.title))
      const details = within(await screen.findByTestId('collapse-content-generic:fileChange'))
      return { user, actions, details }
    }

    it('keeps the deletion diff and one inert path without opening the missing file', async () => {
      const { user, actions, details } = await expandChange({ writtenPaths: [], args: { files: [path] } })
      const review = screen.getByTestId('open-tool-diff-patch')
      expect(review).toHaveTextContent('−1')
      await user.click(review)
      expect(actions.openDiffReview).toHaveBeenCalledWith({ kind: 'tool-call', toolCallId: 'patch', filePath: path })
      expect(await details.findByText(deleted.oldText)).toBeVisible()
      const paths = details.getAllByText(path)
      await user.click(paths[0])
      expect.soft(actions.openArtifactFile).not.toHaveBeenCalled()
      expect.soft(actions.openPath).not.toHaveBeenCalled()
      expect.soft(details.queryAllByRole('link')).toHaveLength(0)
      expect(paths).toHaveLength(1)
      await user.pointer({ target: paths[0], keys: '[MouseRight]' })
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    })

    it.each([undefined, 'added', 'unknown'] as const)(
      'opens the surviving file with changeKind %s',
      async (changeKind) => {
        const { user, actions, details } = await expandChange({
          blocks: [{ type: 'diff', path, changeKind, oldText: changeKind ? '' : 'before', newText: 'after' }]
        })
        await user.click(details.getByRole('link', { name: path }))
        expect(actions.openArtifactFile).toHaveBeenCalledWith(path)
      }
    )

    it('keeps a deleted line location visible and inert', async () => {
      const { details } = await expandChange({ locations: [{ path, line: 7 }] })
      expect(details.getByText(':7')).toBeVisible()
      expect(details.queryByRole('link')).not.toBeInTheDocument()
    })

    it('allows navigation when the same path was recreated', async () => {
      const { details } = await expandChange({
        blocks: [deleted, { type: 'diff', path, changeKind: 'added', newText: 'replacement' }]
      })
      expect(details.getAllByRole('link', { name: path })).toHaveLength(2)
    })

    it('only opens the modified file in a multi-file patch with a deleted line location', async () => {
      const modified = '/tmp/changed.ts'
      const { user, actions, details } = await expandChange({
        title: 'Edit 2 files',
        locations: [{ path, line: 7 }, { path: ` ${modified} ` }],
        blocks: [deleted, { type: 'diff', path: modified, oldText: 'before', newText: 'after' }]
      })
      expect(details.getByText(path)).toBeVisible()
      const link = details.getByRole('link')
      expect(link).toHaveTextContent(modified)
      await user.click(link)
      expect(actions.openArtifactFile).toHaveBeenCalledWith(modified)
    })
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

  it.each([
    ['EnterPlanMode', 'Enter Plan Mode', '进入计划模式'],
    ['EnterWorktree', 'EnterWorktree', '进入工作树'],
    ['ExitWorktree', 'ExitWorktree', '退出工作树']
  ])('localizes the Claude Code %s header in zh-CN', (name, title, label) => {
    const translations = zhCnLocale as Record<string, string>
    mockTranslate.mockImplementation((key: string) => translations[key] ?? key)
    try {
      render(<Tool tool={{ kind: 'generic', name, title, category: 'plan', args: {} }} />)
      expect(screen.getByText(label)).toBeInTheDocument()
      expect(screen.queryByText(/^(Enter|Exit)/)).not.toBeInTheDocument()
    } finally {
      mockTranslate.mockImplementation((key: string) => key)
    }
  })

  it('renders generic tool titles with muted normal styling', () => {
    const { rerender } = render(
      <Tool tool={{ kind: 'generic', name: 'custom_tool', title: 'Custom tool', category: 'other' }} />
    )
    expect(screen.getByText('Custom tool')).toHaveClass('font-normal', 'text-muted-foreground')

    rerender(<Tool tool={{ kind: 'generic', name: 'search_tool', title: 'Search tool', category: 'search' }} />)
    expect(screen.getByText('Search tool')).toHaveClass('font-normal', 'text-muted-foreground')
  })

  it('renders Pi shell task tools with muted shell-row styling', () => {
    const translations = zhCnLocale as Record<string, string>
    mockTranslate.mockImplementation((key: string) => translations[key] ?? key)
    try {
      const { container } = render(
        <Tool
          tool={{
            kind: 'generic',
            name: 'shell_task_read',
            title: 'shell_task_read',
            category: 'other',
            args: { execution_id: 'exec-1' }
          }}
        />
      )
      const label = screen.getByText('读取 Shell 任务输出')
      expect(label).toHaveClass('font-normal', 'text-muted-foreground')
      expect(label).not.toHaveClass('font-medium')
      expect(container.querySelector('.lucide-terminal')).toBeInTheDocument()
    } finally {
      mockTranslate.mockImplementation((key: string) => key)
    }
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
    expect(screen.queryByText('message.tools.sections.exitCode: 0')).not.toBeInTheDocument()
  })

  it('prefers canonical terminal output and hides exitCode but renders signal, and truncated badges for shell tools', async () => {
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
    expect(screen.queryByText('message.tools.sections.exitCode: 1')).not.toBeInTheDocument()
    expect(screen.getByText('message.tools.sections.signal: SIGTERM')).toBeInTheDocument()
    expect(screen.getByText('error.truncatedBadge')).toBeInTheDocument()
    expect(screen.queryByText(/terminalId/)).not.toBeInTheDocument()
  })

  it('renders localized terminal signal, and truncated badges in non-English locales', () => {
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

      expect(screen.queryByText('退出码: 1')).not.toBeInTheDocument()
      expect(screen.getByText('信号: SIGTERM')).toBeInTheDocument()
      expect(screen.getByText('已截断')).toBeInTheDocument()
    } finally {
      mockTranslate.mockImplementation((key: string) => key)
    }
  })
})
