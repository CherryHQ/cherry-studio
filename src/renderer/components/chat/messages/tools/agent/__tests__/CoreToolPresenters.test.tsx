import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'

import { BackgroundShellContext } from '../../../blocks/BackgroundShellContext'
import { CompactLivePreviewContext } from '../../../hooks/useMessageDisclosureState'
import { AgentToolsType } from '../../shared/agentToolTypes'
import { AgentToolCallCard } from '../AgentToolCallCard'
import { GlobTool } from '../GlobTool'
import { GrepTool } from '../GrepTool'
import { resolveCanonicalToolPresentation } from '../toolRendererRegistry'

vi.mock('@renderer/components/chat/messages/MessageListProvider', () => ({
  useOptionalMessageListActions: () => ({}),
  useOptionalMessageListTopicId: () => undefined,
  useOptionalMessageListUiSelectors: () => undefined
}))

vi.mock('@renderer/components/CodeViewer', () => ({
  default: ({ value, language }: { value: string; language?: string }) => (
    <pre data-testid="code-viewer" data-language={language}>
      {value}
    </pre>
  )
}))

vi.mock('../AgentFileDiffView', () => ({
  AgentFileDiffView: ({ filePath, hunks }: { filePath?: string; hunks?: unknown[] }) => (
    <div data-testid="agent-file-diff" data-hunks={JSON.stringify(hunks)}>
      {filePath}
    </div>
  )
}))

vi.mock('../TerminalOutput', () => ({
  TerminalOutput: ({ content }: { content: string }) => <pre data-testid="terminal-output">{content}</pre>
}))

vi.mock('../../shared/ClickableFilePath', () => ({
  ClickableFilePath: ({ path, line, displayName }: { path: string; line?: number | null; displayName?: string }) => (
    <a data-testid="clickable-file-path" data-path={path} data-line={line ?? ''} href="#file">
      {displayName ?? path}
    </a>
  )
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown> | string) => {
      if (key === 'message.tools.activity.taskId' && typeof params === 'object') {
        return `Task ${params.id}`
      }
      if (typeof params === 'string') return params
      return key
    }
  }),
  initReactI18next: { type: '3rdParty', init: vi.fn() }
}))

describe('Core tool presenters (AC3, AC8, AC9)', () => {
  it('expands a silent command without printing the Codex receipt', async () => {
    const user = userEvent.setup()
    render(
      <AgentToolCallCard
        toolCallId="silent"
        toolName={AgentToolsType.Bash}
        canonicalTool={{ kind: 'shell', command: 'true', terminal: { exitCode: 0 } }}
        output={{ type: 'commandExecution', aggregatedOutput: '', exitCode: 0 }}
        status="done"
      />
    )
    await user.click(screen.getByRole('button', { name: /true/ }))
    expect(screen.getByTestId('collapse-content-Bash')).toHaveTextContent(/^true$/)
    expect(screen.queryByTestId('tool-command-preview')).not.toBeInTheDocument()
  })

  it('leaves no nested actions wrapper for a settled shell task action', () => {
    render(
      <AgentToolCallCard
        toolCallId="shell-task"
        toolName={AgentToolsType.Bash}
        toolTaskId="task-1"
        input={{ command: 'echo ok' }}
        status="done"
      />
    )
    const trigger = screen.getByRole('button')
    const siblings = [...(trigger.parentElement?.children ?? [])].filter((element) => element !== trigger)
    expect(siblings).toHaveLength(1)
    expect(siblings[0]).toBeEmptyDOMElement()
  })

  it('shows the first line when collapsed and preserves the exact multiline input on expand', async () => {
    const user = userEvent.setup()
    const command = 'echo "two  spaces"\necho done'
    render(<AgentToolCallCard toolName={AgentToolsType.Bash} input={{ command }} status="done" />)
    expect(screen.getByTestId('tool-command-preview').textContent).toBe('echo "two  spaces"…')
    await user.click(screen.getByRole('button'))
    expect(screen.getByTestId('collapse-content-Bash').textContent).toBe(command)
  })

  it('AC3: keeps heavy viewers unmounted while Read, Edit, and Bash rows are collapsed', async () => {
    const user = userEvent.setup()

    const { unmount } = render(
      <AgentToolCallCard
        toolCallId="read-lazy"
        toolName={AgentToolsType.Read}
        input={{ file_path: '/src/a.ts' }}
        output={'1→const ok = true'}
        status="done"
      />
    )
    expect(screen.queryByTestId('code-viewer')).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
    unmount()

    const { unmount: unmountEdit } = render(
      <AgentToolCallCard
        toolCallId="edit-lazy"
        toolName={AgentToolsType.Edit}
        input={{ file_path: '/src/b.ts', old_string: 'a', new_string: 'b' }}
        status="done"
      />
    )
    expect(screen.queryByTestId('agent-file-diff')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button'))
    expect(screen.getByTestId('agent-file-diff')).toHaveTextContent('/src/b.ts')
    unmountEdit()

    render(
      <AgentToolCallCard
        toolCallId="bash-lazy"
        toolName={AgentToolsType.Bash}
        input={{ command: 'echo hello' }}
        output="hello"
        status="done"
      />
    )
    expect(screen.queryByText('hello')).not.toBeInTheDocument()
    expect(screen.queryByTestId('terminal-output')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button'))
    const terminalOutputs = await screen.findAllByTestId('terminal-output')
    expect(terminalOutputs.map((el) => el.textContent)).toEqual(['hello'])
    expect(within(screen.getByTestId('collapse-content-Bash')).getByText('echo hello')).toBeVisible()
    expect(screen.queryByTestId('tool-command-preview')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button'))
    expect(screen.getByTestId('tool-command-preview')).toHaveTextContent('echo hello')
  })

  it('keeps just six recent lines until expanded and honors collapse across updates', async () => {
    const user = userEvent.setup()
    const shell = (tail: string) => (
      <AgentToolCallCard
        toolCallId="live"
        toolName={AgentToolsType.Bash}
        input={{ command: 'pnpm test' }}
        output={tail}
        status="invoking"
        isStreaming
      />
    )
    const { rerender } = render(shell(''))
    expect(screen.getByRole('button', { name: /pnpm test/ })).toHaveAttribute('aria-expanded', 'false')
    const log = 'first\nb\nc\nd\ne\nf\nlast\n'
    rerender(shell(log))
    expect(screen.queryByText(/first/)).toBeNull()
    expect(screen.getByText(/last/)).toBeVisible()
    await user.click(screen.getByRole('button'))
    expect(await screen.findByText(/first/)).toHaveAttribute('data-testid', 'terminal-output')
    await user.click(screen.getByRole('button'))
    rerender(shell(log + 'next'))
    expect(screen.getByText(/next/)).toBeVisible()
    expect(screen.queryByTestId('terminal-output')).toBeNull()
  })

  it('keeps a streaming Bash command single-line without the 6-line preview inside CompactLivePreviewContext', () => {
    render(
      <CompactLivePreviewContext value={true}>
        <AgentToolCallCard
          toolCallId="compact-live"
          toolName={AgentToolsType.Bash}
          input={{ command: 'pnpm test:renderer' }}
          output={'line 1\nline 2\nline 3\nlast preview line\n'}
          status="invoking"
          isStreaming
        />
      </CompactLivePreviewContext>
    )

    expect(screen.getByTestId('tool-command-preview')).toHaveTextContent('pnpm test:renderer')
    expect(screen.queryByText(/last preview line/)).toBeNull()
    expect(screen.queryByTestId('terminal-output')).toBeNull()
  })

  it('keeps a background Bash row single-line outside compact previews', () => {
    render(
      <BackgroundShellContext value={new Set(['background-shell'])}>
        <AgentToolCallCard
          toolCallId="background-shell"
          toolName={AgentToolsType.Bash}
          input={{ command: 'git log -n 2 -S omit' }}
          output={'line 1\nline 2\nlast preview line\n'}
          status="invoking"
          isStreaming
        />
      </BackgroundShellContext>
    )

    expect(screen.getByTestId('tool-command-preview')).toHaveTextContent('git log -n 2 -S omit')
    expect(screen.getByText('message.tools.agent_background')).toBeVisible()
    expect(screen.queryByText(/last preview line/)).toBeNull()
    expect(screen.queryByTestId('terminal-output')).toBeNull()
  })

  it('hides the shell preview once a command finishes or fails and reveals output only on expand', async () => {
    const user = userEvent.setup()
    const log = 'Exit code 1\nHTTP 502: Bad Gateway'
    const { rerender } = render(
      <AgentToolCallCard
        toolCallId="shell-settle"
        toolName={AgentToolsType.Bash}
        input={{ command: 'gh pr list' }}
        output={log}
        status="invoking"
        isStreaming
      />
    )
    expect(screen.getByText(/HTTP 502/)).toBeVisible()

    rerender(
      <AgentToolCallCard
        toolCallId="shell-settle"
        toolName={AgentToolsType.Bash}
        input={{ command: 'gh pr list' }}
        output={log}
        status="done"
      />
    )
    expect(screen.queryByText(/HTTP 502/)).not.toBeInTheDocument()
    expect(screen.queryByTestId('terminal-output')).not.toBeInTheDocument()

    rerender(
      <AgentToolCallCard
        toolCallId="shell-settle"
        toolName={AgentToolsType.Bash}
        input={{ command: 'gh pr list' }}
        output={log}
        status="error"
        hasError
      />
    )
    expect(screen.queryByText(/HTTP 502/)).not.toBeInTheDocument()
    expect(screen.queryByTestId('terminal-output')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button'))
    expect(await screen.findByText(/HTTP 502/)).toHaveAttribute('data-testid', 'terminal-output')
  })

  it('uses compact ToolHeader for collapsed long Bash commands and reveals full command plus output on expand', async () => {
    const user = userEvent.setup()
    const command =
      'gh pr list --repo CherryHQ/cherry-studio --state open --limit 100 --json number,title,author --search "provider OR model"'
    const output = 'Exit code 1\nHTTP 502: Bad Gateway'

    render(
      <AgentToolCallCard
        toolCallId="bash-long-compact"
        toolName={AgentToolsType.Bash}
        input={{ command }}
        output={output}
        status="error"
        hasError
      />
    )

    const preview = screen.getByTestId('tool-command-preview')
    expect(preview).toHaveAttribute('title', command)
    expect(screen.queryByText(/HTTP 502/)).not.toBeInTheDocument()
    expect(screen.queryByTestId('terminal-output')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button'))
    const expanded = screen.getByTestId('collapse-content-Bash')
    expect(screen.queryByTestId('tool-command-preview')).not.toBeInTheDocument()
    expect(within(expanded).getByText(command)).toBeVisible()
    expect(await within(expanded).findByText(/HTTP 502/)).toHaveAttribute('data-testid', 'terminal-output')
  })

  it('AC8: restores Read offset/limit line jump, Edit replace_all, and TaskOutput/TaskStop taskId', () => {
    const { rerender } = render(
      <AgentToolCallCard
        toolCallId="read-range"
        toolName={AgentToolsType.Read}
        input={{ file_path: '/src/range.ts', offset: 15, limit: 20 }}
        output="content"
        status="done"
      />
    )
    const readLink = screen.getByTestId('clickable-file-path')
    expect(readLink).toHaveAttribute('data-path', '/src/range.ts')
    expect(readLink).toHaveAttribute('data-line', '15')
    expect(readLink).toHaveTextContent(/^range\.ts$/)

    rerender(
      <AgentToolCallCard
        toolCallId="edit-all"
        toolName={AgentToolsType.Edit}
        input={{ file_path: '/src/all.ts', old_string: 'x', new_string: 'y', replace_all: true }}
        status="done"
      />
    )
    expect(screen.getByText('replace_all')).toBeInTheDocument()

    rerender(
      <AgentToolCallCard
        toolCallId="notebook-edit"
        toolName={AgentToolsType.NotebookEdit}
        input={{ notebook_path: '/workspace/notebooks/analysis.ipynb', new_source: 'print(1)' }}
        status="done"
      />
    )
    const notebookLink = screen.getByTestId('clickable-file-path')
    expect(notebookLink).toHaveAttribute('data-path', '/workspace/notebooks/analysis.ipynb')
    expect(notebookLink).toHaveTextContent(/^analysis\.ipynb$/)

    rerender(
      <AgentToolCallCard
        toolCallId="task-out"
        toolName={AgentToolsType.TaskOutput}
        input={{ taskId: 'task-99', block: false, timeout: 1000 }}
        output="running"
        status="done"
      />
    )
    expect(screen.getByText('Task task-99')).toBeInTheDocument()
  })

  it('forwards canonical.edit hunks directly to AgentFileDiffView even when oldString/newString are omitted', async () => {
    const user = userEvent.setup()
    render(
      <AgentToolCallCard
        toolCallId="edit-hunks"
        toolName="Edit"
        canonicalTool={{
          kind: 'edit',
          rawName: 'Edit',
          filePath: '/src/cursor-edit.ts',
          hunks: [{ oldString: 'const oldFlag = false', newString: 'const oldFlag = true' }]
        }}
        status="done"
      />
    )
    await user.click(screen.getByRole('button'))
    const diff = screen.getByTestId('agent-file-diff')
    expect(diff).toHaveTextContent('/src/cursor-edit.ts')
    expect(JSON.parse(diff.getAttribute('data-hunks') ?? '[]')).toEqual([
      { oldString: 'const oldFlag = false', newString: 'const oldFlag = true' }
    ])
  })

  it('AC8: re-renders canonical task_control transitions without hook errors or manual remount keys', () => {
    const outputCanonical = {
      kind: 'task_control',
      action: 'output',
      taskId: 'bg-1',
      status: 'completed'
    } as CanonicalToolCall
    const stopCanonical = {
      kind: 'task_control',
      action: 'stop',
      taskId: 'bg-1',
      status: 'completed'
    } as CanonicalToolCall
    const listCanonical = {
      kind: 'task_control',
      action: 'list',
      rawName: 'TaskList',
      status: 'completed'
    } as CanonicalToolCall

    expect(resolveCanonicalToolPresentation(outputCanonical).key).toBe('TaskOutput')
    const { rerender } = render(
      <AgentToolCallCard toolCallId="tc-1" toolName="TaskOutput" canonicalTool={outputCanonical} status="done" />
    )
    expect(screen.getByText('Task bg-1')).toBeInTheDocument()

    rerender(<AgentToolCallCard toolCallId="tc-1" toolName="TaskStop" canonicalTool={stopCanonical} status="done" />)
    expect(screen.getByText('Task bg-1')).toBeInTheDocument()

    rerender(<AgentToolCallCard toolCallId="tc-1" toolName="TaskList" canonicalTool={listCanonical} status="done" />)
    expect(screen.getByText('TaskList')).toBeInTheDocument()

    const offsetEdit = resolveCanonicalToolPresentation({
      kind: 'edit',
      filePath: '/src/offset.ts',
      oldString: 'old',
      newString: 'new',
      oldStartLine: 42,
      newStartLine: 42
    })
    expect(offsetEdit.key).toBe(AgentToolsType.Edit)
    const { rerender: rerenderBody } = render(<>{offsetEdit.renderBody?.()}</>)
    expect(screen.getByTestId('agent-file-diff')).toHaveAttribute(
      'data-hunks',
      JSON.stringify([{ oldString: 'old', newString: 'new', oldStartLine: 42, newStartLine: 42 }])
    )

    const offsetMultiEdit = resolveCanonicalToolPresentation({
      kind: 'multi_edit',
      filePath: '/src/offset.ts',
      edits: [{ oldString: 'a', newString: 'b', oldStartLine: 10, newStartLine: 12 }]
    })
    expect(offsetMultiEdit.key).toBe(AgentToolsType.MultiEdit)
    rerenderBody(<>{offsetMultiEdit.renderBody?.()}</>)
    expect(screen.getByTestId('agent-file-diff')).toHaveAttribute(
      'data-hunks',
      JSON.stringify([{ oldString: 'a', newString: 'b', oldStartLine: 10, newStartLine: 12 }])
    )
  })

  it('AC9: GrepTool parses POSIX and Windows paths with line jumps, shows path in header, and caps >200 lines', () => {
    const longOutput = [
      String.raw`C:\src\win.ts:42:const winMatch = true`,
      '/Users/dev/app.ts:17:export const posixMatch = 1',
      ...Array.from({ length: 220 }, (_, i) => `/Users/dev/line-${i}.ts:${i + 1}:hit`)
    ].join('\n')

    const presentation = GrepTool({
      input: { pattern: 'Match', path: '/Users/dev' },
      output: longOutput
    })

    const { rerender } = render(
      <div>
        {presentation.header}
        {presentation.headerLink}
        {presentation.headerTrailing}
      </div>
    )
    const headerLink = screen.getByTestId('clickable-file-path')
    expect(headerLink).toHaveAttribute('data-path', '/Users/dev')
    expect(screen.getByText('Match')).toBeInTheDocument()

    rerender(<div>{presentation.renderBody?.()}</div>)
    const links = screen.getAllByTestId('clickable-file-path')
    expect(links).toHaveLength(200)
    expect(links[0]).toHaveAttribute('data-path', String.raw`C:\src\win.ts`)
    expect(links[0]).toHaveAttribute('data-line', '42')
    expect(links[1]).toHaveAttribute('data-path', '/Users/dev/app.ts')
    expect(links[1]).toHaveAttribute('data-line', '17')
    expect(screen.getByText('message.tools.truncated')).toBeInTheDocument()
  })

  it('AC9: GlobTool supports Windows paths, shows search path in header, and caps >200 lines', () => {
    const longGlob = [
      String.raw`D:\repo\index.ts`,
      '/repo/src/main.ts',
      ...Array.from({ length: 210 }, (_, i) => `/repo/src/file-${i}.ts`)
    ].join('\n')

    const presentation = GlobTool({
      input: { pattern: '**/*.ts', path: String.raw`D:\repo` },
      output: longGlob
    })

    const { rerender } = render(
      <div>
        {presentation.header}
        {presentation.headerLink}
        {presentation.headerTrailing}
      </div>
    )
    expect(screen.getByTestId('clickable-file-path')).toHaveAttribute('data-path', String.raw`D:\repo`)

    rerender(<div>{presentation.renderBody?.()}</div>)
    const links = screen.getAllByTestId('clickable-file-path')
    expect(links).toHaveLength(200)
    expect(links[0]).toHaveAttribute('data-path', String.raw`D:\repo\index.ts`)
    expect(links[1]).toHaveAttribute('data-path', '/repo/src/main.ts')
    expect(screen.getByText('message.tools.truncated')).toBeInTheDocument()
  })

  it('renders codemode rows in the agent timeline with lazy code and output details', async () => {
    const user = userEvent.setup()
    render(
      <AgentToolCallCard
        toolCallId="codemode-native"
        toolName="codemode"
        input={{ description: 'Count source files', code: 'const n = 42\nreturn n' }}
        output={{ result: { count: 42 }, logs: ['scanned'] }}
        status="done"
      />
    )

    expect(screen.getByText('Count source files')).toBeInTheDocument()
    expect(screen.queryByTestId('code-viewer')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button'))
    expect(await screen.findByTestId('code-viewer')).toHaveTextContent('const n = 42')
    expect(screen.getByText('scanned')).toBeInTheDocument()
    expect(screen.getByText(/"count": 42/)).toBeInTheDocument()
  })

  it('renders canonical pi:codemode payloads with a string result', async () => {
    const user = userEvent.setup()
    render(
      <AgentToolCallCard
        toolCallId="codemode-canonical"
        toolName="codemode"
        canonicalTool={{
          kind: 'custom',
          customType: 'pi:codemode',
          payload: { code: 'text(42)' },
          fallback: { kind: 'generic', name: 'codemode', title: 'Codemode', category: 'shell' }
        }}
        output={'Script completed\n42'}
        status="done"
      />
    )

    await user.click(screen.getByRole('button'))
    expect(await screen.findByTestId('code-viewer')).toHaveTextContent('text(42)')
    expect(screen.getByText(/Script completed/)).toBeInTheDocument()
  })

  it('promotes user-audience media outside collapsed codemode rows and renders remaining media cleanly inside the expanded body', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <AgentToolCallCard
        toolCallId="codemode-media"
        toolName="mcp__cherry_studio__codemode"
        canonicalTool={{
          kind: 'custom',
          customType: 'cherry:meta',
          payload: {
            toolName: 'codemode',
            input: { description: 'Create channel & export media', code: 'return 1' }
          },
          fallback: { kind: 'generic', name: 'codemode', title: 'codemode', category: 'other' }
        }}
        output={{
          content: [
            { type: 'text', text: 'WeChat QR ready to scan.' },
            { type: 'image', data: 'UE5HREFUQQ==', mimeType: 'image/png', annotations: { audience: ['user'] } },
            { type: 'audio', data: 'UklGRg==', mimeType: 'audio/wav', annotations: { audience: ['user'] } },
            {
              type: 'resource',
              resource: { uri: 'file:///tmp/summary.pdf', mimeType: 'application/pdf', blob: 'JVBERi0xLjQ=' }
            },
            {
              type: 'resource_link',
              uri: 'https://example.com/docs',
              name: 'Channel Setup Guide'
            }
          ]
        }}
        status="done"
      />
    )

    // User-audience image & audio render standalone outside the collapsed code drawer; resources stay in the body.
    expect(screen.queryByTestId('code-viewer')).not.toBeInTheDocument()
    const img = screen.getByRole('img')
    expect(img).toHaveAttribute('src', 'data:image/png;base64,UE5HREFUQQ==')
    expect(screen.queryByRole('link', { name: 'Channel Setup Guide' })).not.toBeInTheDocument()
    await vi.waitFor(() => expect(container.querySelector('audio')).toBeTruthy())

    // Expanding shows clean text output + remaining resource/links without duplicating promoted media or raw base64.
    await user.click(screen.getByRole('button', { name: /Create channel & export media/i }))
    expect(await screen.findByTestId('code-viewer')).toHaveTextContent('return 1')
    expect(screen.getByText('WeChat QR ready to scan.')).toBeInTheDocument()
    expect(await screen.findByRole('link', { name: 'Channel Setup Guide' })).toBeInTheDocument()
    const downloadLink = screen.getByRole('link', { name: 'common.download' })
    expect(downloadLink).toHaveAttribute('download', 'summary.pdf')
    expect(downloadLink).toHaveAttribute('href', 'data:application/octet-stream;base64,JVBERi0xLjQ=')
    await screen.findByText('summary.pdf')
    expect(screen.getAllByRole('img')).toHaveLength(1)
    expect(screen.queryByText(/UE5HREFUQQ==/)).not.toBeInTheDocument()
  })
})

it('routes cherry session search and read through their dedicated presenters', async () => {
  const user = userEvent.setup()
  const { unmount } = render(
    <AgentToolCallCard
      toolCallId="search-session"
      toolName="session_search"
      isCherrySessionTool
      input={{ query: '新增' }}
      output={{
        sessions: [{ sessionId: 'session-found', sessionName: 'Named session' }]
      }}
      status="done"
    />
  )
  expect(screen.getByText('新增')).toBeInTheDocument()
  await user.click(screen.getByRole('button'))
  expect(screen.getByText('Named session')).toBeInTheDocument()
  expect(screen.queryByText(/'sessions'/)).not.toBeInTheDocument()
  unmount()

  render(
    <AgentToolCallCard
      toolCallId="read-session"
      toolName="session_read"
      isCherrySessionTool
      input={{ session_id: 'session-found', message_id: 'message-1' }}
      output={{
        source: 'agent',
        sessionId: 'session-found',
        sessionName: 'Named session',
        messages: [{ id: 'message-1', role: 'user', data: { parts: [{ type: 'text', text: 'Read me' }] } }]
      }}
      status="done"
    />
  )
  expect(screen.getByText('Named session')).toBeInTheDocument()
  expect(screen.getByText('message-1')).toBeInTheDocument()
  await user.click(screen.getByRole('button'))
  expect(screen.getByText('Read me')).toBeInTheDocument()
  expect(screen.queryByText('session_id')).not.toBeInTheDocument()
})

it('links one Pi edit to its changed lines and leaves multiple or failed edits unanchored', () => {
  const entry = { oldString: 'keep\nold\nend', newString: 'keep\nnew\nmore\nend', newStartLine: 6 }
  const call = { kind: 'multi_edit' as const, filePath: '/repo/settings.ts', edits: [entry] }
  const { rerender } = render(<>{resolveCanonicalToolPresentation(call)?.headerLink}</>)
  const link = screen.getByTestId('clickable-file-path')
  expect(link).toHaveTextContent(/^settings.ts$/)
  expect(link).toHaveAttribute('data-line', '7')
  rerender(<>{resolveCanonicalToolPresentation({ ...call, edits: [entry, entry] })?.headerLink}</>)
  expect(link).toHaveAttribute('data-line', '')
  rerender(<>{resolveCanonicalToolPresentation(call, { hasError: true })?.headerLink}</>)
  expect(link).toHaveAttribute('data-line', '')
})
