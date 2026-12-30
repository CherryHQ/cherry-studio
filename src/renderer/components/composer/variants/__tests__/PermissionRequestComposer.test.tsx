import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type * as ReactI18next from 'react-i18next'
import { SWRConfig } from 'swr'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import { projectToolCall } from '@renderer/components/chat/messages/tools/model/projectToolCall'
import type { ToolCallView } from '@renderer/components/chat/messages/tools/model/toolCallView'
import enUS from '@renderer/i18n/locales/en-us.json'
import { toast } from '@renderer/services/toast'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { CherryMessagePart } from '@shared/data/types/message'

import PermissionRequestComposer, { type PermissionRequestComposerRequest } from '../PermissionRequestComposer'

vi.unmock('@data/hooks/useDataApi')

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      const template =
        {
          'agent.toolPermission.error.sendFailed': 'Failed to send your decision. Please try again.',
          'agent.toolPermission.knowledge.unresolved': 'Unresolved target: folder is invalid or unavailable',
          'agent.toolPermission.knowledge.unresolvedNotFound': 'Unresolved target: folder does not exist',
          'agent.toolPermission.knowledge.unresolvedWrongBase':
            'Unresolved target: folder does not belong to this knowledge base',
          'agent.toolPermission.reasonLabel': 'Reason for rejection (optional)',
          'agent.toolPermission.reasonPlaceholder': 'Tell the Agent what to do instead',
          'agent.toolPermission.risk.title': 'What this does',
          'agent.toolPermission.risk.destructive': 'Deletes or overwrites data.',
          'agent.toolPermission.risk.irreversible': 'Cannot be undone automatically.',
          'agent.toolPermission.risk.network': 'Sends data over the network or fetches remote content.',
          'agent.toolPermission.confirmation': 'Allow tool call?',
          'agent.toolPermission.knowledge.baseRoot': '{{name}} (root)',
          'agent.toolPermission.knowledge.root': 'Knowledge base root',
          'common.loading': 'Loading...',
          'agent.toolPermission.agent_config.unknown_skills': enUS['agent.toolPermission.agent_config.unknown_skills'],
          'agent.toolPermission.inputPreview': 'Tool input preview',
          'agent.toolPermission.button.allow': 'Allow',
          'local_agents.allow_always': '始终允许',
          'local_agents.allow_always_host': '始终允许主机：{{host}}',
          'local_agents.allow_always_target': '始终允许：{{target}}',
          'local_agents.allow_once': '允许一次',
          'local_agents.allow_session': '本次会话内允许',
          'local_agents.deny_always': '始终拒绝',
          'local_agents.deny_always_host': '始终拒绝主机：{{host}}',
          'agent.toolPermission.button.allowOnce': 'Allow this invocation',
          'agent.toolPermission.workingDirectory': 'Working directory',
          'agent.toolPermission.button.deny': 'Deny',
          'agent.toolPermission.button.run': 'Run',
          'agent.toolPermission.waiting': 'Waiting for tool permission decision...',
          'message.processing': 'Processing',
          'message.tools.activity.checking': 'Checking',
          'message.tools.activity.projectChecks': 'project checks',
          'message.tools.activity.relatedContent': 'related content',
          'message.tools.activity.searching': 'Searching',
          'message.tools.activity.usingExtension': 'Bringing in an extension',
          'message.tools.labels.mcpServerTool': 'MCP Server Tool',
          'message.tools.labels.tool': 'Tool',
          'message.tools.sections.input': 'Input',
          'agent.toolPermission.title': 'Approval required',
          'agent.toolPermission.source': 'From',
          'agent.toolPermission.subagent': 'Subagent',
          'agent.toolPermission.background': 'Background task',
          'common.cancel': 'Cancel'
        }[key] ?? key
      return template.replace(/\{\{(\w+)\}\}/g, (_, token: string) => String(params?.[token] ?? ''))
    }
  })
}))

vi.mock('@renderer/components/CodeViewer', () => ({
  default: ({ maxHeight, value }: { maxHeight?: number; value: string }) => (
    <div data-max-height={maxHeight} data-testid="code-viewer">
      {value}
    </div>
  )
}))

const part = {
  type: 'tool-CustomTool',
  toolName: 'CustomTool',
  toolCallId: 'call-1',
  state: 'approval-requested',
  input: { command: 'pnpm test' },
  approval: { id: 'approval-1' }
} as unknown as CherryMessagePart

function makeToolCall(
  overrides: {
    id?: string
    name?: string
    toolType?: 'builtin' | 'mcp' | 'provider'
    input?: unknown
    canonical?: ToolCallView['canonical']
    mcp?: ToolCallView['identity']['mcp']
  } = {}
): ToolCallView {
  const toolCallId = overrides.id ?? 'call-1'
  const name = overrides.name ?? 'CustomTool'
  return {
    id: toolCallId,
    identity: {
      toolCallId,
      wireName: name,
      displayName: name,
      toolType: overrides.mcp ? 'mcp' : (overrides.toolType ?? 'builtin'),
      ...(overrides.mcp ? { mcp: overrides.mcp } : {})
    },
    ...(overrides.canonical ? { canonical: overrides.canonical } : {}),
    input: overrides.input ?? { command: 'pnpm test' },
    execution: { phase: 'awaiting-approval', approvalId: 'approval-1' },
    turnEnded: false
  }
}

function makeRequest(overrides: Partial<PermissionRequestComposerRequest> = {}): PermissionRequestComposerRequest {
  return {
    messageId: 'message-1',
    toolCallId: 'call-1',
    approvalId: 'approval-1',
    title: 'CustomTool',
    toolCall: makeToolCall(),
    match: {
      part,
      state: 'approval-requested',
      toolCallId: 'call-1',
      messageId: 'message-1',
      approvalId: 'approval-1',
      input: { command: 'pnpm test' }
    },
    ...overrides
  }
}

describe('PermissionRequestComposer', () => {
  it('takes focus from the selected conversation tab and approves once on Enter', async () => {
    const user = userEvent.setup()
    const onRespond = vi.fn()
    const tab = (
      <button type="button" data-tab-id="chat" data-active="true">
        Conversation
      </button>
    )
    const { rerender } = render(<>{tab}</>)
    await user.click(screen.getByRole('button'))
    rerender(
      <>
        {tab}
        <PermissionRequestComposer request={makeRequest()} onRespond={onRespond} />
      </>
    )
    await user.keyboard('{Enter}')
    expect(onRespond).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ approved: true }))
  })

  it('ignores held keys, overlays, other decisions and hidden approvals', () => {
    const onRespond = vi.fn()
    const { rerender } = render(
      <>
        <div role="dialog">
          <button type="button">Dismiss</button>
        </div>
        <div data-composer-decision="">
          <button type="button">Other decision</button>
        </div>
        <PermissionRequestComposer request={makeRequest()} onRespond={onRespond} />
      </>
    )
    fireEvent.keyDown(document.body, { key: 'Enter', repeat: true })
    fireEvent.keyDown(screen.getByText('Dismiss'), { key: 'Escape' })
    fireEvent.keyDown(screen.getByText('Other decision'), { key: 'Escape' })
    rerender(
      <div inert>
        <PermissionRequestComposer request={makeRequest()} onRespond={onRespond} />
      </div>
    )
    fireEvent.keyDown(document.body, { key: 'Enter' })
    expect(onRespond).not.toHaveBeenCalled()
  })

  it('returns the original scoped native permission option', async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    const request = makeRequest({
      approvalOptions: [
        { optionId: 'native-session-grant', decision: 'acceptForSession', name: 'Allow during this session' },
        { optionId: 'native-deny', decision: 'decline', name: 'Reject this operation' }
      ]
    })
    render(<PermissionRequestComposer request={request} onRespond={onRespond} />)
    expect(screen.queryByRole('button', { name: 'Allow' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Allow during this session' }))
    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledWith({
        match: request.match,
        approved: true,
        updatedInput: { localPermissionOption: 'native-session-grant' }
      })
    )
  })

  it.each([
    { label: 'allow_always' as const, expectedText: '始终允许' },
    { label: 'allow_session' as const, expectedText: '本次会话内允许' }
  ])('translates explicit $label option labels and shows option warnings', async ({ label, expectedText }) => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    const request = makeRequest({
      approvalOptions: [
        {
          optionId: 'allow_scoped',
          decision: label === 'allow_always' ? 'acceptAlways' : 'acceptForSession',
          label,
          name: 'Scoped allow',
          warning: 'Runs shell commands without further prompts'
        },
        { optionId: 'custom', decision: 'acceptAlways', name: 'Allow only /tmp/project' },
        { optionId: 'reject', decision: 'decline', label: 'deny', name: 'Reject' }
      ]
    })
    render(<PermissionRequestComposer request={request} onRespond={onRespond} />)
    expect(screen.getByTestId('permission-option-warnings')).toHaveTextContent(
      'Runs shell commands without further prompts'
    )
    expect(screen.getByRole('button', { name: 'Allow only /tmp/project' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Deny' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: expectedText }))
    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledWith({
        match: request.match,
        approved: true,
        updatedInput: { localPermissionOption: 'allow_scoped' }
      })
    )
  })

  it('keeps clean raw tool previews with approvalOptions carried out-of-band', () => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    const request = makeRequest({
      toolCall: makeToolCall({ input: { command: 'pnpm build' } }),
      approvalOptions: [{ optionId: 'session', decision: 'acceptForSession', name: 'Allow for session' }]
    })
    render(<PermissionRequestComposer request={request} onRespond={onRespond} />)
    expect(screen.getByText(/pnpm build/)).toBeVisible()
    expect(screen.queryByText(/localPermissionOptions/)).not.toBeInTheDocument()
  })

  it('shows the canonical tool operation without protocol envelope and returns the original grant ID', async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    const request = makeRequest({
      toolCall: makeToolCall({
        input: {
          file_path: '/tmp/report.txt',
          content: 'report body'
        },
        canonical: {
          kind: 'write',
          title: 'Write report',
          filePath: '/tmp/report.txt',
          content: 'report body',
          status: 'pending'
        }
      }),
      approvalOptions: [{ optionId: 'once', decision: 'accept', label: 'allow_once', name: 'Allow once' }]
    })
    render(<PermissionRequestComposer request={request} onRespond={onRespond} />)
    expect(screen.getByText('/tmp/report.txt')).toBeVisible()
    expect(await screen.findByText('report body')).toBeVisible()
    expect(screen.queryByText('localAcpTool')).not.toBeInTheDocument()
    expect(screen.queryByText('localPermissionOptions')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '允许一次' }))
    expect(onRespond).toHaveBeenCalledWith({
      match: request.match,
      approved: true,
      updatedInput: { localPermissionOption: 'once' }
    })
  })

  it('supports Enter/Esc shortcuts and emphasizes only the primary allow option for local options', async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    const request = makeRequest({
      approvalOptions: [
        { optionId: 'allow-once', decision: 'accept', label: 'allow_once', name: 'Allow once' },
        { optionId: 'allow-session', decision: 'acceptAlways', label: 'allow_always', name: 'Always allow' },
        { optionId: 'deny-once', decision: 'decline', label: 'deny', name: 'Reject' }
      ]
    })
    const { rerender } = render(<PermissionRequestComposer request={request} onRespond={onRespond} />)

    const primaryAllow = screen.getByRole('button', { name: '允许一次' })
    const secondaryAllow = screen.getByRole('button', { name: '始终允许' })
    const primaryReject = screen.getByRole('button', { name: 'Deny' })

    expect(primaryAllow).toHaveTextContent('Enter')
    expect(secondaryAllow).not.toHaveTextContent('Enter')
    expect(primaryReject).toHaveTextContent('Esc')
    expect(primaryAllow.className).toContain('bg-neutral-900')
    expect(secondaryAllow.className).toContain('bg-secondary')
    expect(primaryReject.className).toContain('border-border')

    fireEvent.keyDown(document, { key: 'Enter' })
    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledWith({
        match: request.match,
        approved: true,
        updatedInput: { localPermissionOption: 'allow-once' }
      })
    )

    const nextRequest = makeRequest({
      approvalId: 'approval-2',
      toolCall: request.toolCall,
      approvalOptions: request.approvalOptions,
      match: { ...makeRequest().match, approvalId: 'approval-2' }
    })
    rerender(<PermissionRequestComposer request={nextRequest} onRespond={onRespond} />)

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledWith({
        match: nextRequest.match,
        approved: false,
        updatedInput: { localPermissionOption: 'deny-once' }
      })
    )
  })

  function makeShellRequest(command: string, commandPolicy: PermissionRequestComposerRequest['commandPolicy']) {
    return makeRequest({
      title: 'Bash',
      commandPolicy,
      toolCall: makeToolCall({ id: 'bash-call-1', name: 'Bash', input: { command } })
    })
  }

  it('localizes the variable warning in stored command approvals', () => {
    const request = makeShellRequest('echo "$value"', {
      revision: '1',
      reason: "A variable in this command can't be checked before it runs",
      rules: []
    })
    render(<PermissionRequestComposer request={request} onRespond={vi.fn()} />)
    expect(screen.getByTestId('command-policy-summary')).toHaveTextContent('agent.toolPermission.variableWarning')
  })

  // Catch the card dropping the guard reason, a matched rule, the segment that matched, or the cwd.
  it('shows the guard reason, each matched rule with its segment, and the cwd before granting one invocation', async () => {
    const user = userEvent.setup()
    const onRespond = vi.fn()
    const request = makeShellRequest('cd repo && git reset --hard', {
      cwd: '/workspace/project',
      revision: '1',
      reason: 'Runs outside the sandbox.',
      rules: [
        {
          ruleId: 'git-discard-worktree',
          reasonCode: 'git-discard-worktree',
          evidence: 'git reset --hard',
          label: 'Discard local Git changes'
        }
      ]
    })
    render(<PermissionRequestComposer request={request} onRespond={onRespond} />)

    const summary = screen.getByTestId('command-policy-summary')
    expect(within(summary).getByText('Runs outside the sandbox.')).toBeVisible()
    expect(within(summary).getByText('Discard local Git changes')).toBeVisible()
    expect(within(summary).getByText('git reset --hard')).toBeVisible()
    expect(within(screen.getByTestId('permission-preview')).getByTitle('/workspace/project')).toBeVisible()

    await user.click(screen.getByRole('button', { name: /Allow this invocation/ }))
    expect(onRespond).toHaveBeenCalledWith({ match: request.match, approved: true })
  })

  // Catch the rule name shown twice (reason sentence + tag) or the whole command repeated as its segment.
  it('shows a rules-only reason once and omits a segment that is the whole command', () => {
    render(
      <PermissionRequestComposer
        request={makeShellRequest('git reset --hard', {
          revision: '1',
          reason: 'Discard local Git changes',
          rules: [
            {
              ruleId: 'git-discard-worktree',
              reasonCode: 'git-discard-worktree',
              evidence: 'git reset --hard',
              label: 'Discard local Git changes'
            }
          ]
        })}
        onRespond={vi.fn()}
      />
    )

    const summary = screen.getByTestId('command-policy-summary')
    expect(within(summary).getAllByText('Discard local Git changes')).toHaveLength(1)
    expect(summary).not.toHaveTextContent('git reset --hard')
  })

  // Catch the raw command, rule tags or cwd showing up before the user asks for them.
  it('says what a summarized command does first and keeps the command behind a toggle', async () => {
    const user = userEvent.setup()
    const onRespond = vi.fn()
    const command = "bun '/app/file-tasks.mjs' apply --plan 0123"
    const request = makeShellRequest(command, {
      cwd: '/workspace/project',
      revision: '1',
      reason: 'Moves files',
      summary: { text: 'Move 128 files in Downloads into 5 subfolders.', path: '/home/me/Downloads' },
      rules: [{ ruleId: 'file-tasks', reasonCode: 'file-tasks', evidence: command, label: 'Moves files' }]
    })
    render(<PermissionRequestComposer request={request} onRespond={onRespond} />)

    expect(screen.getByText('Move 128 files in Downloads into 5 subfolders.')).toBeVisible()
    expect(screen.queryByTestId('permission-preview')).not.toBeInTheDocument()
    expect(screen.queryByText('Moves files')).not.toBeInTheDocument()

    const toggle = screen.getByRole('button', { name: 'agent.toolPermission.viewCommand' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('permission-preview')).toHaveTextContent('apply --plan 0123')
    expect(screen.getByText('/home/me/Downloads')).toBeVisible()
    expect(onRespond).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: /Allow this invocation/ }))
    expect(onRespond).toHaveBeenCalledWith({ match: request.match, approved: true })
  })

  // Catch a user approving a move without any way to see which files go where.
  it('lists the files of a summarized command behind their own toggle', async () => {
    const user = userEvent.setup()
    const request = makeShellRequest("bun '/app/file-tasks.mjs' apply --plan 0123", {
      revision: '1',
      reason: 'Moves files',
      summary: {
        text: 'Move 2 files in Downloads into 2 subfolders.',
        files: [
          { from: 'a.png', to: 'Images/a.png' },
          { from: 'b.pdf', to: 'Documents/b.pdf' }
        ]
      },
      rules: []
    })
    render(<PermissionRequestComposer request={request} onRespond={vi.fn()} />)

    const toggle = screen.getByRole('button', { name: /agent\.toolPermission\.viewFiles/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await user.click(toggle)
    const rows = within(screen.getByTestId('command-approval-files')).getAllByRole('listitem')
    expect(rows.map((row) => row.textContent)).toEqual(['a.pngImages/a.png', 'b.pdfDocuments/b.pdf'])
    expect(screen.getByRole('button', { name: 'agent.toolPermission.viewCommand' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  })

  // Catch a user allowing a read, or a tool with unknown reads, without being told that the contents leave the computer.
  it.each([
    ['a file read', makeToolCall({ id: 'read-1', name: 'Read', input: { path: '/home/me/report.pdf' } })],
    [
      'an MCP tool',
      makeToolCall({
        id: 'mcp-1',
        name: 'mcp__files__to_markdown',
        input: { path: '/home/me/report.pdf' },
        mcp: { serverId: 'files', serverName: 'files', toolName: 'to_markdown' }
      })
    ]
  ])('says what allowing means for %s, once and above the preview', async (_case, toolCall) => {
    const user = userEvent.setup()
    const onRespond = vi.fn()
    const text = "Wants to read what's inside report.pdf. If you allow it, the contents go to the model."
    const request = makeRequest({
      title: 'Read',
      toolCall,
      commandPolicy: { revision: 'file-contents', reason: text, summary: { text }, rules: [] }
    })
    render(<PermissionRequestComposer request={request} onRespond={onRespond} />)

    expect(screen.getAllByText(text)).toHaveLength(1)
    expect(screen.getByText(text).compareDocumentPosition(screen.getByTestId('permission-preview'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    )
    expect(screen.getAllByRole('button', { name: /Allow/ })).toHaveLength(1)
    await user.click(screen.getByRole('button', { name: /Allow this invocation/ }))
    expect(onRespond).toHaveBeenCalledWith({ match: request.match, approved: true })
  })

  // Catch approvals persisted before rule labels existed rendering empty tags.
  it('falls back to the matched segment for rules persisted without a label', () => {
    render(
      <PermissionRequestComposer
        request={makeShellRequest('git reset --hard', {
          revision: '1',
          reason: 'May discard working-tree changes.',
          rules: [{ ruleId: 'git-discard-worktree', reasonCode: 'git-discard-worktree', evidence: 'git reset --hard' }]
        })}
        onRespond={vi.fn()}
      />
    )

    const summary = screen.getByTestId('command-policy-summary')
    expect(within(summary).getByText('May discard working-tree changes.')).toBeVisible()
    expect(within(summary).getByText('git reset --hard')).toBeVisible()
  })

  it('opens the requesting subagent without deciding its approval', async () => {
    const user = userEvent.setup()
    const onRespond = vi.fn()
    const onOpenSource = vi.fn()
    const source = { toolCallId: 'spawn-a', title: 'Review changes', isBackgrounded: true }
    render(
      <PermissionRequestComposer request={makeRequest({ source })} onRespond={onRespond} onOpenSource={onOpenSource} />
    )

    screen.getByRole('button', { name: 'Review changes' }).focus()
    await user.keyboard('{Enter}')

    expect(onOpenSource).toHaveBeenCalledWith(source)
    expect(onRespond).not.toHaveBeenCalled()
  })

  it('submits an approval decision', async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    render(
      <PermissionRequestComposer
        request={makeRequest({ title: 'Allow CustomTool to run focused tests?' })}
        onRespond={onRespond}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))

    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
    expect(onRespond).toHaveBeenCalledWith({
      match: makeRequest().match,
      approved: true
    })
  })

  it('submits a denial decision without a reason when the box is empty', async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    render(<PermissionRequestComposer request={makeRequest()} onRespond={onRespond} />)

    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))

    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
    expect(onRespond).toHaveBeenCalledWith({
      match: makeRequest().match,
      approved: false
    })
  })

  it('trims and submits user feedback without changing the denial decision', async () => {
    const user = userEvent.setup()
    const onRespond = vi.fn().mockResolvedValue(undefined)
    render(<PermissionRequestComposer request={makeRequest()} onRespond={onRespond} />)

    await user.type(screen.getByRole('textbox', { name: 'Reason for rejection (optional)' }), '  use a copy instead  ')
    await user.click(screen.getByRole('button', { name: 'Deny' }))

    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
    expect(onRespond).toHaveBeenCalledWith({
      match: makeRequest().match,
      approved: false,
      reason: 'use a copy instead'
    })
  })

  it('renders MCP tool name with the argument preview', () => {
    render(
      <PermissionRequestComposer
        request={makeRequest({
          title: 'lookup_docs',
          toolCall: makeToolCall({
            id: 'mcp-call-1',
            name: 'lookup_docs',
            toolType: 'mcp',
            input: { query: 'composer' },
            mcp: {
              serverId: 'docs-server',
              serverName: 'Docs',
              toolName: 'lookup_docs',
              description: 'Search project documentation.'
            }
          })
        })}
        onRespond={vi.fn()}
      />
    )

    expect(screen.getByText('Search project documentation.')).toBeInTheDocument()

    expect(screen.getByText('query')).toBeInTheDocument()
    expect(screen.getByText('composer')).toBeInTheDocument()
  })

  it.each([
    { toolName: 'mcp__cherry_tools__kb_manage', batch: true, root: false, expected: ['Folder A', 'Shared/Folder B'] },
    { toolName: 'kb_manage', batch: false, root: false, expected: ['Folder A'] },
    { toolName: 'mcp__cherry-tools__kb_manage', batch: false, root: true, expected: ['MCV Beta (root)'] },
    {
      toolName: 'kb_manage',
      batch: true,
      root: true,
      expected: ['MCV Beta (root)', 'Shared/Folder B', 'MCV Beta (root)']
    }
  ])('shows the effective destination for $toolName ($expected)', async ({ toolName, batch, root, expected }) => {
    const folderA = '019a4000-0000-7000-8000-000000000001'
    const folderB = '019a4000-0000-7000-8000-000000000002'
    const baseId = 'knowledge-base'
    const get = vi.spyOn(dataApiService, 'get')
    get.mockImplementation(async (path: string) => {
      if (root && path === `/knowledge-bases/${baseId}`) {
        return { id: baseId, name: 'MCV Beta' }
      }
      if (path === `/knowledge-items/${folderA}`) {
        return { id: folderA, baseId, type: 'directory', data: { source: '/fixture/Folder A' } }
      }
      if (path === `/knowledge-items/${folderB}`) {
        return {
          id: folderB,
          baseId,
          type: 'directory',
          data: { source: '/fixture/Folder B', relativePath: 'Shared/Folder B' }
        }
      }
      throw new Error(`Unexpected lookup: ${path}`)
    })
    const input = {
      action: 'add',
      baseId,
      ...(!root && { groupId: folderA }),
      ...(batch
        ? {
            items: [
              { type: 'note', content: 'First note' },
              { type: 'note', content: 'Second note', groupId: folderB },
              ...(root ? [{ type: 'note', content: 'Third note' }] : [])
            ]
          }
        : { type: 'note', content: 'First note' })
    }
    const toolCall = projectToolCall({
      type: `tool-${toolName}`,
      toolCallId: 'call-kb',
      state: 'approval-requested',
      input,
      approval: { id: 'approval-kb' }
    })
    if (!toolCall) throw new Error('Expected a pending tool call')

    try {
      render(<PermissionRequestComposer request={makeRequest({ toolCall })} onRespond={vi.fn()} />)
      const destinations = screen.getByRole('list', { name: 'agent.toolPermission.knowledge.destinations' })
      await waitFor(() => {
        expect(
          within(destinations)
            .getAllByRole('listitem')
            .map((item) => item.textContent)
        ).toEqual(expected)
      })
    } finally {
      get.mockRestore()
    }
  })

  it('hides the previous root while the next base loads and keeps decisions available on failure', async () => {
    const beta = Promise.withResolvers<never>()
    const get = vi.spyOn(dataApiService, 'get').mockImplementation(async (path: string) => {
      if (path === '/knowledge-bases/alpha') return { id: 'alpha', name: 'MCV Alpha' }
      if (path === '/knowledge-bases/beta') return beta.promise
      throw new Error(`Unexpected lookup: ${path}`)
    })
    const onRespond = vi.fn()
    const preview = (baseId: string) => {
      const toolCall = makeToolCall({
        name: 'kb_manage',
        input: { action: 'add', baseId, type: 'note', content: 'Note' }
      })
      return (
        <SWRConfig value={{ provider: () => new Map() }}>
          <PermissionRequestComposer request={makeRequest({ toolCall })} onRespond={onRespond} />
        </SWRConfig>
      )
    }

    try {
      const { rerender } = render(preview('alpha'))
      await waitFor(() => expect(screen.getByRole('listitem')).toHaveTextContent('MCV Alpha (root)'))
      rerender(preview('beta'))
      expect(screen.getByRole('listitem').textContent).toBe('Loading...')

      expect(get.mock.calls.map(([path]) => path)).toContain('/knowledge-bases/beta')
      beta.reject(new Error('Base unavailable'))
      await waitFor(() => expect(screen.getByRole('listitem').textContent).toBe('Knowledge base root'))
      expect(screen.getByRole('button', { name: 'Allow' })).toBeEnabled()
      expect(screen.getByRole('button', { name: 'Deny' })).toBeEnabled()
    } finally {
      get.mockRestore()
    }
  })

  describe('knowledge write destinations', () => {
    const baseId = 'knowledge-base'
    const foreignFolder = {
      baseId: 'other-base',
      type: 'directory',
      data: { source: '/fixture/Foreign Folder', relativePath: 'Foreign/Folder' }
    }

    function spyOnLookup() {
      const get = vi.spyOn(dataApiService, 'get')
      onTestFinished(() => {
        get.mockRestore()
      })
      return get
    }

    async function checkDestinations(groupId: string, expected: string[], overrides: string[] = []) {
      const note = { type: 'note', content: 'First note' }
      const toolCall = projectToolCall({
        type: 'tool-kb_manage',
        toolCallId: 'call-kb',
        state: 'approval-requested',
        input: {
          action: 'add',
          baseId,
          groupId,
          ...(overrides.length ? { items: [note, ...overrides.map((id) => ({ ...note, groupId: id }))] } : note)
        },
        approval: { id: 'approval-kb' }
      })
      if (!toolCall) throw new Error('Expected a pending tool call')
      const request = makeRequest({ toolCall })
      const onRespond = vi.fn().mockResolvedValue(undefined)

      render(<PermissionRequestComposer request={request} onRespond={onRespond} />)
      const destinations = screen.getByRole('list', { name: 'agent.toolPermission.knowledge.destinations' })
      await waitFor(() => {
        expect(
          within(destinations)
            .getAllByRole('listitem')
            .map((item) => item.textContent)
        ).toEqual(expected)
      })
      return { request, onRespond }
    }

    it('explains a missing directory and still accepts approval', async () => {
      const missingId = '019a4000-0000-7000-8000-000000000003'
      spyOnLookup().mockRejectedValue(DataApiErrorFactory.notFound('KnowledgeItem', missingId))
      const { request, onRespond } = await checkDestinations(missingId, ['Unresolved target: folder does not exist'])
      const allow = screen.getByRole('button', { name: 'Allow' })
      expect(allow).toBeEnabled()
      fireEvent.click(allow)
      await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
      expect(onRespond).toHaveBeenCalledWith({ match: request.match, approved: true })
    })

    it('explains a foreign directory without exposing its name or path', async () => {
      const foreignId = '019a4000-0000-7000-8000-000000000004'
      spyOnLookup().mockResolvedValue({ id: foreignId, ...foreignFolder })
      await checkDestinations(foreignId, ['Unresolved target: folder does not belong to this knowledge base'])
      expect(screen.getByRole('button', { name: 'Allow' })).toBeEnabled()
    })

    it('keeps inherited and overridden destinations in order and distinguishes lookup failures', async () => {
      const valid = '019a4000-0000-7000-8000-000000000005'
      const missing = '019a4000-0000-7000-8000-000000000006'
      const foreign = '019a4000-0000-7000-8000-000000000007'
      const file = '019a4000-0000-7000-8000-000000000008'
      const failed = '019a4000-0000-7000-8000-000000000009'
      spyOnLookup().mockImplementation(async (path: string) => {
        switch (path) {
          case `/knowledge-items/${valid}`:
            return { id: valid, baseId, type: 'directory', data: { source: '/fixture/Inherited' } }
          case `/knowledge-items/${missing}`:
            throw DataApiErrorFactory.notFound('KnowledgeItem', missing)
          case `/knowledge-items/${foreign}`:
            return { id: foreign, ...foreignFolder }
          case `/knowledge-items/${file}`:
            return { id: file, baseId, type: 'file', data: { source: '/fixture/file.txt' } }
          case `/knowledge-items/${failed}`:
            throw DataApiErrorFactory.notFound('Handler', failed)
          default:
            throw new Error(`Unexpected lookup: ${path}`)
        }
      })
      await checkDestinations(
        valid,
        [
          'Inherited',
          'Unresolved target: folder does not exist',
          'Unresolved target: folder does not belong to this knowledge base',
          'Unresolved target: folder is invalid or unavailable',
          'Unresolved target: folder is invalid or unavailable'
        ],
        [missing, foreign, file, failed]
      )
    })

    it('keeps the name of a same-base directory being deleted', async () => {
      const id = '019a4000-0000-7000-8000-000000000010'
      spyOnLookup().mockResolvedValue({
        id,
        baseId,
        type: 'directory',
        status: 'deleting',
        data: { source: '/fixture/Archive' }
      })
      await checkDestinations(id, ['Archive'])
    })
  })

  it('renders the ExitPlanMode plan in the approval preview', () => {
    render(
      <PermissionRequestComposer
        request={makeRequest({
          title: 'ExitPlanMode',
          toolCall: makeToolCall({
            id: 'exit-plan-call-1',
            name: 'ExitPlanMode',
            input: { plan: '# Release plan\n\n1. Run the focused tests' }
          })
        })}
        onRespond={vi.fn()}
      />
    )

    const preview = screen.getByTestId('permission-preview')
    expect(preview).toHaveTextContent('Release plan')
    expect(preview).toHaveTextContent('Run the focused tests')
  })

  it('shows the reason once in the header and warnings in the risk summary', () => {
    render(
      <PermissionRequestComposer
        request={makeRequest({
          title: 'Clean up the old build output',
          toolCall: makeToolCall({
            id: 'bash-call-1',
            name: 'Bash',
            input: { command: 'rm -rf ./dist' }
          })
        })}
        onRespond={vi.fn()}
      />
    )

    expect(screen.getByText('Clean up the old build output')).toBeInTheDocument()
    const summary = screen.getByTestId('permission-risk-summary')
    expect(summary).toHaveTextContent('What this does')
    expect(summary).toHaveTextContent('Deletes or overwrites data.')
    expect(summary).toHaveTextContent('Cannot be undone automatically.')
    expect(summary).not.toHaveTextContent('Clean up the old build output')
    expect(screen.getByTestId('permission-preview')).toHaveTextContent('rm -rf ./dist')
  })

  it('hides the risk summary for read-only commands and keeps the reason in the header', () => {
    render(
      <PermissionRequestComposer
        request={makeRequest({
          title: 'Run the focused tests',
          toolCall: makeToolCall({
            id: 'bash-call-1',
            name: 'Bash',
            input: { command: 'pnpm test' }
          })
        })}
        onRespond={vi.fn()}
      />
    )

    expect(screen.queryByTestId('permission-risk-summary')).not.toBeInTheDocument()
    expect(screen.getByText('Run the focused tests')).toBeInTheDocument()
  })

  it('approves when Enter is pressed outside editable controls', async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    render(<PermissionRequestComposer request={makeRequest()} onRespond={onRespond} />)

    fireEvent.keyDown(document, { key: 'Enter' })

    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
    expect(onRespond).toHaveBeenCalledWith({
      match: makeRequest().match,
      approved: true
    })
  })

  it('denies when Escape is pressed outside editable controls', async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    render(<PermissionRequestComposer request={makeRequest()} onRespond={onRespond} />)

    fireEvent.keyDown(document, { key: 'Escape' })

    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
    expect(onRespond).toHaveBeenCalledWith({
      match: makeRequest().match,
      approved: false
    })
  })

  it('denies with the typed reason when Enter is pressed inside the rejection reason', async () => {
    const user = userEvent.setup()
    const onRespond = vi.fn().mockResolvedValue(undefined)
    render(<PermissionRequestComposer request={makeRequest()} onRespond={onRespond} />)

    const reason = screen.getByRole('textbox', { name: 'Reason for rejection (optional)' })
    await user.click(reason)
    await user.keyboard('use a copy instead{Enter}')

    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
    expect(onRespond).toHaveBeenCalledWith({
      match: makeRequest().match,
      approved: false,
      reason: 'use a copy instead'
    })
    expect(reason).toHaveValue('use a copy instead')
  })

  it.each(['Enter', 'Escape'])('uses the displayed %s shortcut in the empty approval field', async (key) => {
    const user = userEvent.setup()
    const onRespond = vi.fn().mockResolvedValue(undefined)
    render(<PermissionRequestComposer request={makeRequest()} onRespond={onRespond} />)
    await user.click(screen.getByRole('textbox'))
    await user.keyboard(`{${key}}`)
    expect(onRespond).toHaveBeenCalledExactlyOnceWith({ match: makeRequest().match, approved: key === 'Enter' })
  })

  it('keeps explicit approval available while drafting a denial without sending the draft', async () => {
    const user = userEvent.setup()
    const onRespond = vi.fn().mockResolvedValue(undefined)
    render(<PermissionRequestComposer request={makeRequest()} onRespond={onRespond} />)
    await user.type(screen.getByRole('textbox'), 'change the plan')
    await user.click(screen.getByRole('button', { name: 'Allow' }))
    expect(onRespond).toHaveBeenCalledExactlyOnceWith({ match: makeRequest().match, approved: true })
  })

  it('keeps Shift+Enter as a newline inside the rejection reason', async () => {
    const user = userEvent.setup()
    const onRespond = vi.fn().mockResolvedValue(undefined)
    render(<PermissionRequestComposer request={makeRequest()} onRespond={onRespond} />)

    const reason = screen.getByRole('textbox', { name: 'Reason for rejection (optional)' })
    await user.click(reason)
    await user.keyboard('use a copy{Shift>}{Enter}{/Shift}instead')

    expect(onRespond).not.toHaveBeenCalled()
    expect(reason).toHaveValue('use a copy\ninstead')
  })

  it('denies rather than approves when Enter is pressed outside a filled rejection reason', async () => {
    const user = userEvent.setup()
    const onRespond = vi.fn().mockResolvedValue(undefined)
    render(<PermissionRequestComposer request={makeRequest()} onRespond={onRespond} />)

    await user.type(screen.getByRole('textbox', { name: 'Reason for rejection (optional)' }), 'use a copy instead')
    fireEvent.keyDown(document, { key: 'Enter' })

    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
    expect(onRespond).toHaveBeenCalledWith({
      match: makeRequest().match,
      approved: false,
      reason: 'use a copy instead'
    })
  })

  it('does not carry a rejection reason into the next approval request', async () => {
    const user = userEvent.setup()
    const onRespond = vi.fn().mockResolvedValue(undefined)
    const { rerender } = render(<PermissionRequestComposer request={makeRequest()} onRespond={onRespond} />)

    await user.type(screen.getByRole('textbox', { name: 'Reason for rejection (optional)' }), 'use a copy instead')

    rerender(
      <PermissionRequestComposer
        request={makeRequest({ approvalId: 'approval-2', match: { ...makeRequest().match, approvalId: 'approval-2' } })}
        onRespond={onRespond}
      />
    )

    expect(screen.getByRole('textbox', { name: 'Reason for rejection (optional)' })).toHaveValue('')
  })

  it('shows progress and resets actions when the next approval becomes active', async () => {
    const user = userEvent.setup()
    const onRespond = vi.fn(() => new Promise<void>(() => undefined))
    const { rerender } = render(<PermissionRequestComposer request={makeRequest()} onRespond={onRespond} />)

    await user.click(screen.getByRole('button', { name: 'Allow' }))

    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('status')).toHaveTextContent('Processing')
    expect(screen.getByRole('button', { name: 'Allow' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDisabled()

    const nextPart = {
      ...part,
      toolCallId: 'call-2',
      approval: { id: 'approval-2' }
    } as unknown as CherryMessagePart
    const nextRequest = makeRequest({
      toolCallId: 'call-2',
      approvalId: 'approval-2',
      match: {
        ...makeRequest().match,
        part: nextPart,
        toolCallId: 'call-2',
        approvalId: 'approval-2'
      }
    })
    rerender(<PermissionRequestComposer request={nextRequest} onRespond={onRespond} />)

    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    expect(screen.getByRole('button', { name: 'Allow' })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: 'Deny' })).not.toBeDisabled()
  })

  it('re-enables the request when submitting the response fails', async () => {
    const onRespond = vi.fn().mockRejectedValue(new Error('failed'))
    render(<PermissionRequestComposer request={makeRequest()} onRespond={onRespond} />)

    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))

    await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to send your decision. Please try again.'))
    expect(screen.getByRole('button', { name: 'Allow' })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: 'Deny' })).not.toBeDisabled()
  })

  describe('Agent settings changes', () => {
    // Each test uses its own approval, as the preview is fetched once per approval.
    function agentConfigRequest(approvalId: string, serverId: string, name: string, args: Record<string, unknown>) {
      return makeRequest({
        approvalId,
        title: name,
        toolCall: makeToolCall({
          id: 'call-1',
          name,
          toolType: 'mcp',
          input: args,
          mcp: {
            serverId,
            serverName: serverId,
            toolName: name
          }
        })
      })
    }

    it.each([
      ['update_agent', 'workspace', 'update_agent'],
      ['update_agent', 'assistant', 'update_agent'],
      ['config_update', 'workspace', 'config_update'],
      ['config_update', 'cherry_tools', 'config_update']
    ])(
      "shows %s as each changed field's current and new value, read for that approval",
      async (_tool, serverId, name) => {
        const approvalId = `approval-${serverId}-${name}`
        vi.mocked(window.api.ipcApi.request).mockResolvedValueOnce({
          ok: true,
          data: { ok: true, summary: ['Model: Default Model → Other Model'] }
        })
        render(
          <PermissionRequestComposer
            request={agentConfigRequest(approvalId, serverId, name, { model: 'wire::other' })}
            onRespond={vi.fn()}
          />
        )

        expect(await screen.findByText('Model: Default Model → Other Model')).toBeInTheDocument()
        expect(window.api.ipcApi.request).toHaveBeenCalledWith('ai.agent.preview_config_change', { approvalId })
      }
    )

    // A create's arguments carry the whole system prompt; the card shows the new resource instead.
    it('shows a create as the new resource with its raw arguments folded away', async () => {
      const user = userEvent.setup()
      vi.mocked(window.api.ipcApi.request).mockResolvedValueOnce({
        ok: true,
        data: {
          ok: true,
          resource: {
            kind: 'agent',
            name: 'Reviewer',
            emoji: '🧐',
            description: 'Reviews pull requests',
            highlights: ['Other Model']
          }
        }
      })
      render(
        <PermissionRequestComposer
          request={agentConfigRequest('approval-create', 'workspace', 'agent_create', {
            name: 'Reviewer',
            instructions: 'LONG_SYSTEM_PROMPT'
          })}
          onRespond={vi.fn()}
        />
      )

      // Wait for the preview: the raw arguments also name the Agent while it loads.
      expect(await screen.findByText('Reviews pull requests · Other Model')).toBeInTheDocument()
      expect(screen.getByText('Reviewer')).toBeInTheDocument()
      expect(screen.getByText('agent.toolPermission.agent_config.title.create_agent')).toBeInTheDocument()
      expect(screen.queryByText('LONG_SYSTEM_PROMPT')).not.toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Input' }))

      expect(screen.getByText('LONG_SYSTEM_PROMPT')).toBeInTheDocument()
    })

    // Catches a long prompt edit that can only be checked through its shortened summary line.
    it('shows the full current and new text of a long field on demand', async () => {
      const user = userEvent.setup()
      vi.mocked(window.api.ipcApi.request).mockResolvedValueOnce({
        ok: true,
        data: {
          ok: true,
          summary: ['System Prompt: …Reply in English. → …Reply in French.'],
          details: [{ field: 'System Prompt', from: 'FULL_OLD_PROMPT', to: 'FULL_NEW_PROMPT' }]
        }
      })
      render(
        <PermissionRequestComposer
          request={agentConfigRequest('approval-details', 'assistant', 'update_agent', { instructions: 'x' })}
          onRespond={vi.fn()}
        />
      )

      await user.click(await screen.findByRole('button', { name: 'agent.toolPermission.agent_config.full_text' }))

      expect(screen.getByText('FULL_OLD_PROMPT')).toBeInTheDocument()
      expect(screen.getByText('FULL_NEW_PROMPT')).toBeInTheDocument()
    })

    it('keeps the raw arguments on screen while the preview loads', () => {
      vi.mocked(window.api.ipcApi.request).mockReturnValueOnce(new Promise(() => {}))
      render(
        <PermissionRequestComposer
          request={agentConfigRequest('approval-loading', 'assistant', 'update_agent', { model: 'wire::other' })}
          requiresAgentConfigPreview
          onRespond={vi.fn()}
        />
      )

      expect(screen.getByText('agent.toolPermission.agent_config.loading')).toBeInTheDocument()
      expect(screen.getByText('wire::other')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /Allow/ })).toBeDisabled()
    })

    it('explains which skill prevents approval and leaves Deny available', async () => {
      vi.mocked(window.api.ipcApi.request).mockResolvedValueOnce({
        ok: true,
        data: { ok: false, unknownSkillIds: ['missing-skill'] }
      })
      render(
        <PermissionRequestComposer
          request={agentConfigRequest('approval-missing-skill', 'assistant', 'update_agent', {
            skillIds: ['installed-skill', 'missing-skill']
          })}
          requiresAgentConfigPreview
          onRespond={vi.fn()}
        />
      )

      expect(
        await screen.findByText(/Unavailable skills \(missing-skill\).*Import them into the skill library/)
      ).toBeVisible()
      expect(screen.getByRole('button', { name: 'Allow' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Deny' })).toBeEnabled()
    })

    it('falls back to the raw arguments when main cannot preview the change', async () => {
      vi.mocked(window.api.ipcApi.request).mockResolvedValueOnce({ ok: true, data: { ok: false } })
      render(
        <PermissionRequestComposer
          request={agentConfigRequest('approval-refused', 'assistant', 'update_agent', {
            permissionMode: 'bypassPermissions'
          })}
          onRespond={vi.fn()}
        />
      )

      expect(await screen.findByText('agent.toolPermission.agent_config.error')).toBeInTheDocument()
      expect(screen.getByText('bypassPermissions')).toBeInTheDocument()
    })
  })

  it('renders canonical markdown text content previews outside MessageListProvider without crashing', async () => {
    render(
      <PermissionRequestComposer
        request={makeRequest({
          toolCall: makeToolCall({
            id: 'acp-write-1',
            name: 'WriteFile',
            toolType: 'provider',
            input: {},
            canonical: {
              kind: 'generic',
              title: 'Write',
              status: 'pending',
              blocks: [{ type: 'markdown', text: 'Requesting approval to write **tool_kimi.txt**' }]
            }
          })
        })}
        onRespond={vi.fn()}
      />
    )

    expect(await screen.findByText('tool_kimi.txt')).toBeInTheDocument()
  })

  it('deduplicates repeated option warnings and falls back Enter/Esc shortcuts to session/cancel decisions', async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    const approvalOptions = [
      {
        optionId: 'session-1',
        decision: 'acceptForSession' as const,
        label: 'allow_session' as const,
        name: 'Session',
        warning: 'Repeated security warning'
      },
      {
        optionId: 'always-1',
        decision: 'acceptAlways' as const,
        label: 'allow_always' as const,
        name: 'Always',
        warning: 'Repeated security warning'
      },
      { optionId: 'cancel-1', decision: 'cancel' as const, label: 'cancel' as const, name: 'Cancel' }
    ]
    const request = makeRequest({ approvalOptions })
    const { rerender } = render(<PermissionRequestComposer request={request} onRespond={onRespond} />)
    expect(screen.getAllByText('Repeated security warning')).toHaveLength(1)
    fireEvent.keyDown(document, { key: 'Enter' })
    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledWith({
        match: request.match,
        approved: true,
        updatedInput: { localPermissionOption: 'session-1' }
      })
    )

    const nextRequest = makeRequest({
      approvalId: 'approval-cancel',
      approvalOptions,
      match: { ...makeRequest().match, approvalId: 'approval-cancel' }
    })
    rerender(<PermissionRequestComposer request={nextRequest} onRespond={onRespond} />)
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledWith({
        match: nextRequest.match,
        approved: false,
        updatedInput: { localPermissionOption: 'cancel-1' }
      })
    )
  })

  it('previews host-delegated terminal commands without disclosing environment values', () => {
    const request = makeRequest({
      toolCall: makeToolCall({
        name: 'terminal/create',
        input: {
          command: '/bin/bash',
          args: ['-c', 'git status'],
          cwd: '/workspace',
          env: ['GATEWAY_TOKEN']
        },
        canonical: {
          kind: 'generic',
          name: 'terminal/create',
          category: 'shell',
          title: '/bin/bash -c git status',
          status: 'pending',
          args: {
            command: '/bin/bash',
            args: ['-c', 'git status'],
            cwd: '/workspace',
            env: ['GATEWAY_TOKEN']
          }
        }
      })
    })
    render(<PermissionRequestComposer request={request} onRespond={vi.fn()} />)

    const preview = screen.getByTestId('permission-preview')
    expect(preview).toHaveTextContent('/bin/bash')
    expect(preview).toHaveTextContent('git status')
    expect(preview).toHaveTextContent('/workspace')
    expect(preview).toHaveTextContent('GATEWAY_TOKEN')
    expect(preview).not.toHaveTextContent('private-value')
  })

  it('requires explicit activation when approval offers only persistent permission choices', async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    const request = makeRequest({
      approvalOptions: [
        { optionId: 'persistent-allow', decision: 'acceptAlways', name: 'Allow every workspace check' },
        {
          optionId: 'persistent-deny',
          decision: 'decline',
          persistent: true,
          name: 'Reject every workspace check'
        }
      ]
    })

    render(<PermissionRequestComposer request={request} onRespond={onRespond} />)
    fireEvent.keyDown(document, { key: 'Enter' })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onRespond).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: 'Reject every workspace check' }))
    expect(onRespond).toHaveBeenCalledWith({
      match: request.match,
      approved: false,
      updatedInput: { localPermissionOption: 'persistent-deny' }
    })
  })

  it('routes typed feedback to the temporary denial when the agent accepts a reason alongside options', async () => {
    const request = makeRequest()
    const options = [
      { optionId: 'yes', name: 'Allow', decision: 'accept' as const },
      { optionId: 'no', name: 'Deny', decision: 'decline' as const }
    ]
    const onRespond = vi.fn()
    const { rerender } = render(
      <PermissionRequestComposer request={{ ...request, approvalOptions: options }} onRespond={onRespond} />
    )
    expect(screen.queryByRole('textbox')).toBeNull()
    const toolCall = { ...request.toolCall, approvalPrompt: { options, acceptsDenialReason: true } }
    rerender(<PermissionRequestComposer request={{ ...request, toolCall }} onRespond={onRespond} />)
    const reason = screen.getByRole('textbox')
    fireEvent.change(reason, { target: { value: 'Keep it read-only' } })
    fireEvent.keyDown(reason, { key: 'Enter', isComposing: true })
    expect(onRespond).not.toHaveBeenCalled()
    fireEvent.keyDown(reason, { key: 'Enter' })
    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledExactlyOnceWith({
        match: request.match,
        approved: false,
        reason: 'Keep it read-only',
        updatedInput: { localPermissionOption: 'no' }
      })
    )
  })

  it.each(['decline', 'cancel'] as const)(
    'labels a lone local Cancel as Deny and preserves its %s option',
    async (decision) => {
      const request = makeRequest({
        approvalOptions: [
          { optionId: 'yes-once', name: 'Yes, allow once', decision: 'accept', label: 'allow_once' },
          { optionId: 'rej-cancel', name: 'Cancel', decision, label: 'cancel' }
        ]
      })
      const onRespond = vi.fn()
      render(<PermissionRequestComposer request={request} onRespond={onRespond} />)
      expect(screen.queryByRole('textbox')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: /^Deny/ }))
      await waitFor(() =>
        expect(onRespond).toHaveBeenCalledExactlyOnceWith({
          match: request.match,
          approved: false,
          updatedInput: { localPermissionOption: 'rej-cancel' },
          reason: undefined
        })
      )
    }
  )

  it.each([
    ['decline', 'steer', 'steer'],
    ['cancel', 'steer', 'followUp'],
    ['decline', 'followUp', 'followUp']
  ] as const)('routes a typed %s with %s delivery as one user instruction', async (decision, delivery, expected) => {
    const request = makeRequest()
    const options = [
      { optionId: 'ok', name: 'Allow', decision: 'accept' as const },
      {
        optionId: 'no',
        name: 'Reject',
        decision,
        label: decision === 'cancel' ? ('cancel' as const) : ('deny' as const)
      }
    ]
    const toolCall = { ...request.toolCall, approvalPrompt: { options, denialDelivery: delivery } }
    const onRespond = vi.fn()
    render(<PermissionRequestComposer request={{ ...request, toolCall }} onRespond={onRespond} />)
    const reason = screen.getByRole('textbox')
    expect(screen.getByRole('button', { name: /^Deny/ })).toBeVisible()
    fireEvent.change(reason, { target: { value: '  Only inspect  ' } })
    fireEvent.keyDown(reason, { key: 'Enter' })
    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledExactlyOnceWith({
        match: request.match,
        approved: false,
        reason: 'Only inspect',
        denialDelivery: expected,
        updatedInput: { localPermissionOption: 'no' }
      })
    )
  })

  it('orders compact local permission options from deny to allow (matching built-in agents)', () => {
    const request = makeRequest({
      approvalOptions: [
        { optionId: 'allow-once', name: 'Allow once', label: 'allow_once', decision: 'accept' },
        { optionId: 'allow-session', name: 'Allow for session', label: 'allow_session', decision: 'acceptForSession' },
        { optionId: 'reject-once', name: 'Reject', label: 'deny', decision: 'decline' }
      ]
    })

    render(<PermissionRequestComposer request={request} onRespond={vi.fn()} />)

    const actions = screen.getByTestId('permission-actions')
    expect(actions).toHaveAttribute('data-layout', 'inline')
    const buttonTexts = within(actions)
      .getAllByRole('button')
      .map((button) => button.textContent?.replace(/\s+/g, ' ').trim())
    expect(buttonTexts).toEqual(['DenyEsc', '本次会话内允许', '允许一次Enter'])
  })

  it('stacks long Grok-style permission options vertically with primary allow first and dispatches clicked optionId', () => {
    const onRespond = vi.fn()
    const request = makeRequest({
      approvalOptions: [
        {
          optionId: 'allow-always-domain',
          name: 'Yes, always allow github.com for this project',
          decision: 'acceptAlways'
        },
        {
          optionId: 'allow-once',
          name: 'Yes, allow once',
          decision: 'accept'
        },
        {
          optionId: 'reject-once',
          name: 'No, and tell Grok what to do differently',
          decision: 'decline'
        },
        {
          optionId: 'reject-always-domain',
          name: 'No, never allow github.com for this project',
          decision: 'cancel'
        }
      ]
    })

    render(<PermissionRequestComposer request={request} onRespond={onRespond} />)

    const actions = screen.getByTestId('permission-actions')
    expect(actions).toHaveAttribute('data-layout', 'stacked')
    const buttons = within(actions).getAllByRole('button')
    expect(buttons.map((button) => button.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'Yes, allow onceEnter',
      'Yes, always allow github.com for this project',
      'No, and tell Grok what to do differentlyEsc',
      'No, never allow github.com for this project'
    ])

    fireEvent.click(buttons[1])
    expect(onRespond).toHaveBeenCalledWith({
      match: request.match,
      approved: true,
      updatedInput: { localPermissionOption: 'allow-always-domain' }
    })
  })

  it('binds Esc to explicit deny instead of a preceding persistent deny amendment (Codex / ACP)', async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    const request = makeRequest({
      approvalOptions: [
        { optionId: 'accept', decision: 'accept', label: 'allow', name: 'Allow' },
        {
          optionId: 'always-deny-host',
          decision: 'decline',
          name: 'Always deny host: github.com'
        },
        { optionId: 'decline', decision: 'decline', label: 'deny', name: 'Deny' },
        { optionId: 'cancel', decision: 'cancel', label: 'cancel', name: 'Cancel' }
      ]
    })

    render(<PermissionRequestComposer request={request} onRespond={onRespond} />)

    const actions = screen.getByTestId('permission-actions')
    expect(actions).toHaveAttribute('data-layout', 'stacked')
    const buttonTexts = within(actions)
      .getAllByRole('button')
      .map((button) => button.textContent?.replace(/\s+/g, ' ').trim())
    expect(buttonTexts).toEqual(['AllowEnter', 'DenyEsc', 'Always deny host: github.com', 'Cancel'])

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledWith({
        match: request.match,
        approved: false,
        updatedInput: { localPermissionOption: 'decline' }
      })
    )
  })

  it('stacks CJK ACP permission options when wide characters exceed compact visual width', () => {
    const request = makeRequest({
      approvalOptions: [
        { optionId: 'allow-once', decision: 'accept', label: 'allow_once', name: 'Allow once' },
        { optionId: 'allow-domain', decision: 'acceptAlways', name: '始终允许当前项目访问此域名' },
        { optionId: 'reject-once', decision: 'decline', label: 'deny', name: 'Deny' }
      ]
    })

    render(<PermissionRequestComposer request={request} onRespond={vi.fn()} />)

    const actions = screen.getByTestId('permission-actions')
    expect(actions).toHaveAttribute('data-layout', 'stacked')
  })

  it('stacks four medium-width options that would wrap while keeping Codex compact four-option layout inline', () => {
    const mediumRequest = makeRequest({
      approvalOptions: [
        { optionId: 'allow-once', decision: 'accept', name: 'Yes, allow once' },
        { optionId: 'allow-always', decision: 'acceptAlways', name: 'Yes, always allow' },
        { optionId: 'reject-once', decision: 'decline', name: 'No, deny once' },
        { optionId: 'reject-always', decision: 'cancel', name: 'No, never allow' }
      ]
    })
    const { rerender } = render(<PermissionRequestComposer request={mediumRequest} onRespond={vi.fn()} />)
    expect(screen.getByTestId('permission-actions')).toHaveAttribute('data-layout', 'stacked')

    const codexCompactRequest = makeRequest({
      approvalId: 'approval-codex-compact',
      match: { ...makeRequest().match, approvalId: 'approval-codex-compact' },
      approvalOptions: [
        { optionId: 'accept', decision: 'accept', label: 'allow', name: 'Allow' },
        {
          optionId: 'acceptForSession',
          decision: 'acceptForSession',
          label: 'allow_session',
          name: 'Allow for session'
        },
        { optionId: 'decline', decision: 'decline', label: 'deny', name: 'Deny' },
        { optionId: 'cancel', decision: 'cancel', label: 'cancel', name: 'Cancel' }
      ]
    })
    rerender(<PermissionRequestComposer request={codexCompactRequest} onRespond={vi.fn()} />)

    const actions = screen.getByTestId('permission-actions')
    expect(actions).toHaveAttribute('data-layout', 'inline')
    expect(
      within(actions)
        .getAllByRole('button')
        .map((button) => button.textContent?.replace(/\s+/g, ' ').trim())
    ).toEqual(['Cancel', 'DenyEsc', '本次会话内允许', 'AllowEnter'])
  })

  it('localizes Codex command/host amendments instead of mixing English labels with Chinese UI', () => {
    const request = makeRequest({
      approvalOptions: [
        { optionId: 'accept', decision: 'accept', label: 'allow', name: 'Allow' },
        {
          optionId: 'execpolicy-1',
          decision: 'acceptAlways',
          label: 'allow_always_target',
          labelTarget: 'prlctl start Windows 11',
          name: 'Always allow: prlctl start Windows 11'
        },
        {
          optionId: 'deny-host-1',
          decision: 'decline',
          label: 'deny_always_host',
          labelTarget: 'github.com',
          name: 'Always deny host: github.com'
        },
        { optionId: 'decline', decision: 'decline', label: 'deny', name: 'Deny' }
      ]
    })

    render(<PermissionRequestComposer request={request} onRespond={vi.fn()} />)

    const actions = screen.getByTestId('permission-actions')
    expect(actions).toHaveAttribute('data-layout', 'stacked')
    expect(
      within(actions)
        .getAllByRole('button')
        .map((button) => button.textContent?.replace(/\s+/g, ' ').trim())
    ).toEqual(['AllowEnter', '始终允许：prlctl start Windows 11', 'DenyEsc', '始终拒绝主机：github.com'])
  })

  it('stacks and contains huge unbroken Codex command amendments without horizontal overflow', () => {
    const hugeCommand =
      'prlctl exec Windows11 powershell -NoProfile -Command Get-Process explorer; Get-Command node,electron -ErrorAction SilentlyContinue; Get-ChildItem C:\\ProgramFiles\\VeryLongUnbrokenDirectoryNameForOverflowTest\\SubFolder'
    const request = makeRequest({
      approvalOptions: [
        { optionId: 'accept', decision: 'accept', label: 'allow', name: 'Allow' },
        {
          optionId: 'execpolicy-huge',
          decision: 'acceptAlways',
          label: 'allow_always_target',
          labelTarget: hugeCommand,
          name: `Always allow: ${hugeCommand}`
        },
        { optionId: 'cancel', decision: 'cancel', label: 'cancel', name: 'Cancel' }
      ]
    })

    render(<PermissionRequestComposer request={request} onRespond={vi.fn()} />)

    const actions = screen.getByTestId('permission-actions')
    expect(actions).toHaveAttribute('data-layout', 'stacked')
    const expectedLabel = `始终允许：${hugeCommand}`
    const hugeButton = screen.getByRole('button', { name: expectedLabel })
    expect(hugeButton).toHaveClass('w-full', 'min-w-0', 'max-w-full', 'overflow-hidden')
    expect(hugeButton).toHaveAttribute('title', expectedLabel)
    const labelSpan = within(hugeButton).getByText(expectedLabel)
    expect(labelSpan).toHaveClass('line-clamp-2', 'min-w-0', '[overflow-wrap:anywhere]')
  })

  it('keeps short parameterized rules inline when the buttons fit', () => {
    const request = makeRequest({
      approvalOptions: [
        { optionId: 'accept', decision: 'accept', label: 'allow', name: 'Allow' },
        {
          optionId: 'execpolicy-short',
          decision: 'acceptAlways',
          label: 'allow_always_target',
          labelTarget: 'ls',
          name: 'Always allow: ls'
        },
        { optionId: 'decline', decision: 'decline', label: 'deny', name: 'Deny' }
      ]
    })

    render(<PermissionRequestComposer request={request} onRespond={vi.fn()} />)

    const actions = screen.getByTestId('permission-actions')
    expect(actions).toHaveAttribute('data-layout', 'inline')
    expect(
      within(actions)
        .getAllByRole('button')
        .map((button) => button.textContent?.replace(/\s+/g, ' ').trim())
    ).toEqual(['DenyEsc', '始终允许：ls', 'AllowEnter'])
  })

  it.each([false, true])('fits local approval actions to the available width (command rule: %s)', (withCommand) => {
    let observedWidth = 640
    let observerCallback: ResizeObserverCallback | undefined

    class MockResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        observerCallback = callback
      }
      observe(target: Element) {
        Object.defineProperty(target, 'clientWidth', {
          configurable: true,
          get: () => observedWidth
        })
      }
      unobserve() {}
      disconnect() {}
    }

    vi.stubGlobal('ResizeObserver', MockResizeObserver)
    try {
      const request = makeRequest({
        approvalOptions: withCommand
          ? [
              { optionId: 'accept', decision: 'accept', label: 'allow', name: 'Allow' },
              {
                optionId: 'rule',
                decision: 'acceptAlways',
                label: 'allow_always_target',
                labelTarget: 'git worktree prune --verbose',
                name: 'Always allow this command'
              },
              { optionId: 'cancel', decision: 'cancel', label: 'cancel', name: 'Cancel' }
            ]
          : [
              { optionId: 'accept', decision: 'accept', label: 'allow', name: 'Allow' },
              {
                optionId: 'acceptForSession',
                decision: 'acceptForSession',
                label: 'allow_session',
                name: 'Allow for session'
              },
              { optionId: 'decline', decision: 'decline', label: 'deny', name: 'Deny' },
              { optionId: 'cancel', decision: 'cancel', label: 'cancel', name: 'Cancel' }
            ]
      })

      render(<PermissionRequestComposer request={request} onRespond={vi.fn()} />)
      const actions = screen.getByTestId('permission-actions')
      act(() => {
        observerCallback?.([], {} as ResizeObserver)
      })
      expect(actions).toHaveAttribute('data-layout', 'inline')

      observedWidth = 260
      act(() => {
        observerCallback?.([], {} as ResizeObserver)
      })

      expect(actions).toHaveAttribute('data-layout', 'stacked')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('renders full ACP terminal argv and cwd in ShellCommandPreview', () => {
    const request = makeRequest({
      toolCall: makeToolCall({
        name: 'Bash',
        toolType: 'provider',
        input: {
          command: 'git',
          args: ['commit', '-m', 'hello world'],
          cwd: '/workspace/repo',
          env: []
        },
        canonical: {
          kind: 'shell',
          rawName: 'Terminal',
          title: 'Terminal',
          command: "git commit -m 'hello world'",
          cwd: '/workspace/repo'
        }
      })
    })

    render(<PermissionRequestComposer request={request} onRespond={vi.fn()} />)
    const preview = screen.getByTestId('permission-preview')
    expect(preview).toHaveTextContent('/workspace/')
    expect(preview).toHaveTextContent('repo')
    expect(preview).toHaveTextContent("git commit -m 'hello world'")
  })
})
