import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { AgentToolsType } from '../shared/agentToolTypes'
import { GitBrandIcon, GitHubBrandIcon, NpmBrandIcon, PnpmBrandIcon } from '../shared/CommandBrandIcons'
import ToolHeader, { getCommandKindIcon, getFlatToolIntent } from '../ToolHeader'

const mockFlatToolSteps = vi.hoisted(() => ({ current: false }))

vi.mock('@renderer/components/chat/messages/MessageListProvider', () => ({
  useOptionalMessageListUi: () => ({}),
  useOptionalMessageRenderConfig: () => ({ flatToolSteps: mockFlatToolSteps.current })
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const labels: Record<string, string> = {
        'message.tools.flat.terminal': 'Terminal command',
        'message.tools.flat.ran': 'ran',
        'message.tools.flat.running': 'running',
        'message.tools.activity.view': 'View',
        'message.tools.activity.viewing': 'Viewing',
        'message.tools.activity.codeHostInfo': 'code host info',
        'message.tools.activity.projectChanges': 'project changes',
        'message.tools.activity.file': 'file'
      }
      return labels[key] ?? key
    }
  })
}))

describe('getCommandKindIcon', () => {
  it('classifies the program after a leading cd', () => {
    expect(getCommandKindIcon('cd /repo && git status --short')).toBe(GitBrandIcon)
  })

  it('skips env assignments and resolves program paths', () => {
    expect(getCommandKindIcon('CI=1 /usr/local/bin/pnpm test')).toBe(PnpmBrandIcon)
    expect(getCommandKindIcon('LABEL="two words" git status')).toBe(GitBrandIcon)
    expect(getCommandKindIcon("LABEL='a && b' gh pr list")).toBe(GitHubBrandIcon)
  })

  it('tells the GitHub CLI apart from git and maps npx to npm', () => {
    expect(getCommandKindIcon('gh pr list --author me | head')).toBe(GitHubBrandIcon)
    expect(getCommandKindIcon('npx vitest run')).toBe(NpmBrandIcon)
  })

  it('returns nothing for unbranded or cd-only commands', () => {
    expect(getCommandKindIcon('echo hello')).toBeUndefined()
    expect(getCommandKindIcon('cd /repo')).toBeUndefined()
  })
})

describe('getFlatToolIntent', () => {
  it('returns trimmed intent and falls back to description only when enabled', () => {
    expect(getFlatToolIntent({ intent: '  Check PR checks  ', description: 'Run gh' }, true)).toBe('Check PR checks')
    expect(getFlatToolIntent({ description: '  List open PRs  ' }, true)).toBe('List open PRs')
    expect(getFlatToolIntent({ description: 'List open PRs' }, false)).toBeUndefined()
    expect(getFlatToolIntent({ intent: '   ', description: '' }, true)).toBeUndefined()
    expect(getFlatToolIntent(null, true)).toBeUndefined()
  })
})

describe('ToolHeader flat intent rendering', () => {
  beforeEach(() => {
    mockFlatToolSteps.current = true
  })

  it('renders readable Bash activity inline alongside intent and raw command preview', () => {
    const { rerender } = render(
      <ToolHeader
        toolName={AgentToolsType.Bash}
        args={{ command: 'gh pr list --state open', description: 'List open PRs' }}
        status="done"
        variant="collapse-label"
        showStatus={false}
      />
    )

    expect(screen.getByText('View code host info')).toBeInTheDocument()
    expect(screen.getByTestId('tool-intent')).toHaveTextContent('List open PRs')
    expect(screen.getByTestId('tool-command-preview')).toHaveTextContent('gh pr list --state open')

    rerender(
      <ToolHeader
        toolName={AgentToolsType.Bash}
        args={{ command: 'gh pr list --state open', description: 'List open PRs' }}
        status="invoking"
        variant="collapse-label"
        showStatus={false}
      />
    )

    expect(screen.getByText('Viewing code host info')).toBeInTheDocument()
  })

  it('prefers intent over description on Bash calls', () => {
    render(
      <ToolHeader
        toolName={AgentToolsType.Bash}
        args={{ command: 'git status', intent: 'Check dirty files', description: 'Run git status' }}
        status="done"
        variant="collapse-label"
        showStatus={false}
      />
    )

    expect(screen.getByTestId('tool-intent')).toHaveTextContent('Check dirty files')
    expect(screen.getByTestId('tool-command-preview')).toHaveTextContent('git status')
  })

  it('omits duplicated Bash description when it matches the command preview', () => {
    render(
      <ToolHeader
        toolName={AgentToolsType.Bash}
        args={{ command: 'git status', description: 'git status' }}
        status="done"
        variant="collapse-label"
        showStatus={false}
      />
    )

    expect(screen.queryByTestId('tool-intent')).toBeNull()
    expect(screen.getByTestId('tool-command-preview')).toHaveTextContent('git status')
  })

  it('renders non-Bash intent inline without suppressing params/description', () => {
    render(
      <ToolHeader
        toolName={AgentToolsType.Read}
        args={{ file_path: 'src/index.ts', intent: 'Inspect entrypoint' }}
        params="index.ts"
        status="done"
        variant="collapse-label"
        showStatus={false}
      />
    )

    expect(screen.getByTestId('tool-intent')).toHaveTextContent('Inspect entrypoint')
    expect(screen.getByText('index.ts')).toBeInTheDocument()
  })
})
