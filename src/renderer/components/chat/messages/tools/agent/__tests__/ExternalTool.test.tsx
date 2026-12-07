import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { type ExternalToolPresentation, ExternalToolPresentationSchema } from '@shared/ai/externalTool'

import { AgentToolCallCard } from '../AgentToolCallCard'
import { getExternalToolDisclosure } from '../ExternalTool'

const mockMessageListActions = vi.hoisted(() => vi.fn())
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@cherrystudio/ui', () => vi.importActual('@cherrystudio/ui'))
vi.mock('../../../MessageListProvider', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useOptionalMessageListActions: () => mockMessageListActions()
}))

function Tool({ tool }: { tool: ExternalToolPresentation }) {
  const item = getExternalToolDisclosure({ tool })
  return (
    <>
      {item.label}
      {item.children}
    </>
  )
}

describe('External tool details', () => {
  it.each(['command', 'CommandLine', 'cmd'])(
    'shows the command from %s and working directory before approval',
    (key) => {
      render(
        <Tool
          tool={{
            title: 'Run workspace check',
            kind: 'execute',
            rawInput: { [key]: 'git status --short', cwd: '/work/project' }
          }}
        />
      )
      expect(screen.getByText('message.tools.sections.command').parentElement).toHaveTextContent('git status --short')
      expect(screen.getByText('/work/project')).toBeInTheDocument()
    }
  )

  it('keeps the tool card usable when an incremental update supplies externalTool or legacy localAcpTool details', () => {
    const { rerender } = render(<AgentToolCallCard toolCallId="call-1" toolName="Tool" />)
    rerender(
      <AgentToolCallCard
        toolCallId="call-1"
        toolName="read_file"
        input={{ externalTool: { title: 'Read report', kind: 'read' } }}
      />
    )
    expect(screen.getByText('Read report')).toBeInTheDocument()

    rerender(
      <AgentToolCallCard
        toolCallId="call-2"
        toolName="ACP: Read legacy report"
        input={{ localAcpTool: { title: 'Read legacy report', kind: 'read' } }}
      />
    )
    expect(screen.getByText('Read legacy report')).toBeInTheDocument()
  })

  it('reads saved native names and nullable locations while showing the readable title', () => {
    const tool = ExternalToolPresentationSchema.parse(
      JSON.parse(
        JSON.stringify({
          name: 'read_file',
          title: 'Read report',
          locations: [
            { path: '/report.txt', line: null },
            { path: '/other.txt', line: 7 }
          ]
        })
      )
    )
    expect(tool.name).toBe('read_file')
    render(<Tool tool={tool} />)
    expect(screen.getByText('Read report')).toBeInTheDocument()
    expect(screen.queryByText('read_file')).not.toBeInTheDocument()
    expect(screen.getByText('/report.txt')).toBeInTheDocument()
    expect(screen.getByText(':7')).toBeInTheDocument()
    expect(screen.queryByText(':null')).not.toBeInTheDocument()
  })

  it('shows updated terminal output and retains it when the native terminal no longer exists', () => {
    const tool = {
      title: 'Run checks',
      kind: 'execute',
      content: [{ type: 'terminal', terminalId: 'term' }],
      terminals: { term: 'checking' }
    }
    const { rerender } = render(<Tool tool={tool} />)
    expect(screen.getByText('checking')).toBeInTheDocument()
    rerender(
      <Tool
        tool={{
          ...tool,
          status: 'completed',
          terminals: { term: 'checks passed' },
          terminalDetails: { term: { truncated: true, exitCode: 0 } }
        }}
      />
    )
    expect(screen.getByText('checks passed')).toBeInTheDocument()
    expect(screen.queryByText('checking')).not.toBeInTheDocument()
    expect(screen.getByText('error.truncatedBadge')).toBeInTheDocument()
    expect(screen.getByText('message.tools.sections.exitCode: 0')).toBeInTheDocument()
  })
  it('renders embedded tool resources instead of their JSON envelope', () => {
    render(
      <Tool
        tool={{
          title: 'Read report',
          content: [
            {
              type: 'content',
              content: {
                type: 'resource',
                resource: { uri: 'report://summary', text: 'Report body' }
              }
            }
          ]
        }}
      />
    )
    expect(screen.getByText('Report body')).toBeInTheDocument()
    expect(screen.getByText('report://summary')).toBeInTheDocument()
    expect(screen.queryByText('message.tools.sections.output')).not.toBeInTheDocument()
  })

  it('renders linked subagent session references without falling back to raw output tables', () => {
    mockMessageListActions.mockReturnValue(undefined)
    render(
      <Tool
        tool={{
          title: 'Delegate task',
          content: [{ type: 'session', sessionId: 'subagent-session-42' }]
        }}
      />
    )
    expect(screen.getByText('agent.toolPermission.subagent')).toBeInTheDocument()
    expect(screen.getByText('subagent-session-42')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /subagent-session-42/ })).toBeNull()
    expect(screen.queryByText('message.tools.sections.output')).not.toBeInTheDocument()
  })

  it('opens the subagent tool flow when clicking a linked session button', () => {
    const openAgentToolFlow = vi.fn()
    mockMessageListActions.mockReturnValue({ openAgentToolFlow })
    const item = getExternalToolDisclosure({
      toolCallId: 'delegate-1',
      tool: {
        title: 'Delegate research',
        content: [{ type: 'session', sessionId: 'subagent-session-99' }]
      }
    })
    render(
      <>
        {item.label}
        {item.children}
      </>
    )
    fireEvent.click(screen.getByRole('button', { name: /subagent-session-99/ }))
    expect(openAgentToolFlow).toHaveBeenCalledWith({
      toolCallId: 'delegate-1',
      title: 'Delegate research'
    })
  })
})
