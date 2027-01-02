import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { mockUseQuery, MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import type * as CherryUi from '@cherrystudio/ui'
import { SubagentStatusProvider } from '@renderer/components/chat/messages/blocks/SubagentStatusContext'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { isDeferredToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'

import { ToolBlockGroupContent } from '../../blocks/ToolBlockGroup'
import { AgentExecutionTimeline } from '../agent/AgentExecutionTimeline'
import { agentInlineResultPresentationRegistry } from '../agent/agentInlineResultPresentationRegistry'
import { AskUserQuestionOptimisticInputProvider } from '../agent/AskUserQuestionOptimisticContext'
import { isValidAgentToolsType } from '../agent/toolRendererRegistry'
import ToolPartRenderer from '../frame/ToolPartRenderer'
import { projectToolCall } from '../model/projectToolCall'
import type { ToolApprovalOutcome, ToolCallIdentity, ToolCallView, ToolExecutionState } from '../model/toolCallView'

vi.mock('@renderer/services/AssistantService', () => ({
  getDefaultAssistant: vi.fn(() => ({
    id: 'test-assistant',
    name: 'Test Assistant',
    settings: {}
  })),
  getDefaultTopic: vi.fn(() => ({
    id: 'test-topic',
    assistantId: 'test-assistant',
    createdAt: new Date().toISOString()
  }))
}))

// Mock dependencies
const mockUseTranslation = vi.fn()

// Parts map drives approval state post-migration. Default: no pending approvals.
const mockPartsMap = vi.hoisted(() => vi.fn((): Record<string, unknown[]> | null => null))
const mockMessageListActions = vi.hoisted(() => vi.fn(() => ({})))
const mockGetToolResult = vi.hoisted(() => vi.fn())
const mockThemeState = vi.hoisted(() => ({ theme: 'light' }))

vi.mock('@renderer/components/chat/messages/blocks/MessagePartsContext', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    useScopedPartsMap: () => mockPartsMap()
  }
})

vi.mock('@renderer/components/chat/messages/MessageListProvider', () => ({
  useOptionalMarkdownActions: () => mockMessageListActions(),
  useOptionalMessageFileActions: () => mockMessageListActions(),
  useOptionalMessageListActions: () => mockMessageListActions(),
  useOptionalMessageListUi: () => ({}),
  useOptionalMessageListUiSelectors: () => ({}),
  useOptionalIsAgentToolFlowActive: () => undefined,
  useOptionalMessageListTopicId: () => undefined
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: (...args: unknown[]) => mockGetToolResult(...args), on: () => () => {} },
  useIpcOn: () => {}
}))

vi.mock('@renderer/hooks/useTheme', () => ({
  useTheme: () => ({ theme: mockThemeState.theme })
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => mockUseTranslation(),
  initReactI18next: {
    type: '3rdParty',
    init: vi.fn()
  }
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof CherryUi>()
  return {
    ...actual,
    Tooltip: ({ children, content }: { children: React.ReactNode; content?: React.ReactNode }) => (
      <>
        {children}
        {content ? <span data-testid="tooltip-content">{content}</span> : null}
      </>
    )
  }
})

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn()
    })
  }
}))

// Mock lucide-react icons
vi.mock('lucide-react', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    Loader2: ({ className }: any) => <span data-testid="loader-icon" className={className} />,
    FileText: () => <span data-testid="file-icon" />,
    Terminal: () => <span data-testid="terminal-icon" />,
    ListTodo: () => <span data-testid="list-icon" />,
    Circle: () => <span data-testid="circle-icon" />,
    CheckCircle: () => <span data-testid="check-circle-icon" />,
    Clock: () => <span data-testid="clock-icon" />,
    Check: () => <span data-testid="check-icon" />,
    TriangleAlert: () => <span data-testid="triangle-alert-icon" />,
    X: () => <span data-testid="x-icon" />,
    Wrench: () => <span data-testid="wrench-icon" />,
    ImageIcon: () => <span data-testid="image-icon" />
  }
})

// Mock CodeViewer (used by ReadTool/WriteTool, depends on useSettings and useCodeStyle)
vi.mock('@renderer/components/CodeViewer', () => ({
  default: ({ value }: any) => <pre data-testid="code-viewer">{value}</pre>
}))

// Mock LoadingIcon
vi.mock('@renderer/components/icons/LoadingIcon', () => ({
  default: () => <span data-testid="loading-icon" />
}))

describe('AgentExecutionTimeline', () => {
  // Mock translations for tools
  const mockTranslations: Record<string, string> = {
    'message.tools.labels.bash': 'Bash',
    'message.tools.labels.readFile': 'Read File',
    'message.tools.labels.todoWrite': 'Todo Write',
    'message.tools.labels.edit': 'Edit',
    'message.tools.labels.write': 'Write',
    'message.tools.labels.grep': 'Grep',
    'message.tools.labels.glob': 'Glob',
    'message.tools.labels.webSearch': 'Web Search',
    'message.tools.labels.webFetch': 'Web Fetch',
    'message.tools.labels.skill': 'Skill',
    'message.tools.labels.task': 'Task',
    'message.tools.labels.taskCreate': 'Create task',
    'message.tools.labels.taskGet': 'View task',
    'message.tools.labels.taskList': 'List tasks',
    'message.tools.labels.taskOutput': 'View task output',
    'message.tools.labels.taskStop': 'Stop task',
    'message.tools.labels.taskUpdate': 'Update task',
    'message.tools.labels.search': 'Search',
    'message.tools.labels.exitPlanMode': 'ExitPlanMode',
    'message.tools.labels.multiEdit': 'MultiEdit',
    'message.tools.labels.notebookEdit': 'NotebookEdit',
    'message.tools.labels.mcpServerTool': 'MCP Server Tool',
    'message.tools.labels.tool': 'Tool',
    'message.tools.invoking': 'Invoking',
    'message.tools.activity.assistantTask': 'task',
    'message.tools.activity.availableFeatures': 'available features',
    'message.tools.activity.availableResources': 'available resources',
    'message.tools.activity.create': 'Create',
    'message.tools.activity.currentFolder': 'current folder',
    'message.tools.activity.executeCommand': 'Run task',
    'message.tools.activity.executingCommand': 'Running task',
    'message.tools.activity.file': 'file',
    'message.tools.activity.handle': 'Handle',
    'message.tools.activity.handling': 'Handling',
    'message.tools.activity.installing': 'Installing',
    'message.tools.activity.modify': 'Modify',
    'message.tools.activity.projectDependencies': 'project requirements',
    'message.tools.activity.searching': 'Finding',
    'message.tools.activity.taskId': 'Task {{id}}',
    'message.tools.activity.taskList': 'task list',
    'message.tools.activity.view': 'View',
    'message.tools.activity.viewing': 'Viewing',
    'message.tools.activity.write': 'Write',
    'message.tools.error': 'Error',
    'message.tools.sections.command': 'Command',
    'message.tools.sections.output': 'Output',
    'message.tools.sections.prompt': 'Prompt',
    'message.tools.sections.input': 'Input',
    'message.tools.status.error': 'Error',
    'agent.toolPermission.decisionDenied': 'Denied',
    'agent.toolPermission.reasonLabel': 'Reason for rejection (optional)',
    'agent.askUserQuestion.title': 'Questions from Agent',
    'agent.askUserQuestion.answered': 'answered',
    'agent.askUserQuestion.skipInterview': 'Skip interview and plan',
    'agent.builtin.cherry_support.diagnostics.prepared': 'An editable description is ready.',
    'agent.builtin.cherry_support.diagnostics.review': 'Review diagnostic report',
    'agent.sidebar_title': 'Agents',
    'message.tools.identity_card.updated': 'Updated',
    'message.tools.identity_card.changes_one': 'Changed {{count}} setting',
    'message.tools.identity_card.changes_other': 'Changed {{count}} settings',
    'library.config.dialogs.create.result.adjust': 'Adjust settings',
    'library.config.dialogs.create.result.start': 'Start conversation',
    'library.type.agent': 'Agent',
    'library.type.assistant': 'Assistant',
    'settings.tool.file_processing.features.document_to_markdown.title': 'Doc Parsing',
    'message.tools.subagent.requestedModel': 'Requested model: {{model}}',
    'message.tools.subagentControl.message': 'Message subagent',
    'message.tools.subagentControl.wait': 'Wait for subagent',
    'message.tools.subagentControl.resume': 'Resume subagent',
    'message.tools.subagentControl.interrupt': 'Interrupt subagent',
    'message.tools.subagentControl.stop': 'Stop subagent',
    'message.tools.subagentControl.list': 'List subagents',
    'message.tools.subagentControl.openSubagent': 'Open subagent',
    'message.tools.subagentControl.targetCount_one': '{{count}} subagent',
    'message.tools.subagentControl.targetCount_other': '{{count}} subagents',
    'message.tools.workflow.orchestrating': 'Orchestrating workflow',
    'message.tools.workflow.run_id': 'Run ID',
    'message.tools.workflow.script': 'Workflow script',
    'message.tools.workflow.script_path': 'Script path',
    'message.tools.workflow.started': 'Started workflow',
    'message.tools.workflow.summary': 'Summary',
    'message.tools.workflow.workflow': 'workflow',
    'message.tools.labels.workflow': 'Workflow',
    'message.tools.status.done': 'Done',
    'message.tools.units.item_one': '{{count}} item',
    'message.tools.units.item_other': '{{count}} items',
    'message.tools.units.line_one': '{{count}} line',
    'message.tools.units.line_other': '{{count}} lines',
    'message.tools.units.file_one': '{{count}} file',
    'message.tools.units.file_other': '{{count}} files',
    'message.tools.units.result_one': '{{count}} result',
    'message.tools.units.result_other': '{{count}} results'
  }

  beforeEach(() => {
    mockPartsMap.mockReturnValue(null) // no parts context: no pending approval
    mockMessageListActions.mockReturnValue({})
    mockThemeState.theme = 'light'
    mockUseTranslation.mockReturnValue({
      t: (key: string, options?: string | Record<string, string | number>) => {
        // Handle plural keys with count option
        if (typeof options === 'object' && options.count !== undefined) {
          const pluralKey = options.count === 1 ? `${key}_one` : `${key}_other`
          const template = mockTranslations[pluralKey] ?? mockTranslations[key] ?? key
          return template.replace('{{count}}', String(options.count))
        }
        if (typeof options === 'object') {
          const template =
            mockTranslations[key] ?? (typeof options.defaultValue === 'string' ? options.defaultValue : key)
          return Object.entries(options).reduce(
            (result, [name, value]) => result.replace(`{{${name}}}`, String(value)),
            template
          )
        }
        return mockTranslations[key] ?? (typeof options === 'string' ? options : key)
      }
    })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  interface LegacyToolShape {
    id?: string
    name: string
    description?: string
    type?: 'provider' | 'builtin' | 'mcp'
    serverId?: string
    serverName?: string
  }

  interface TestToolViewOverrides {
    id?: string
    toolCallId?: string
    tool?: LegacyToolShape
    status?: 'streaming' | 'invoking' | 'pending' | 'done' | 'error' | 'cancelled'
    arguments?: unknown
    partialArguments?: string
    response?: unknown
    canonicalTool?: ToolCallView['canonical']
    approval?: ToolApprovalOutcome
  }

  // Helper to create ToolCallView
  const createToolResponse = (overrides: TestToolViewOverrides = {}): ToolCallView => {
    const tool = overrides.tool ?? {
      id: 'Read',
      name: 'Read',
      description: 'Read a file',
      type: 'provider' as const
    }
    const toolType = tool.type ?? 'provider'
    const toolCallId = overrides.toolCallId ?? 'call-123'
    const status = overrides.status ?? 'pending'
    const response = overrides.response
    const approval = overrides.approval
    const partialArguments = overrides.partialArguments

    const identity: ToolCallIdentity = {
      toolCallId,
      wireName: toolType === 'mcp' && tool.serverId ? `mcp__${tool.serverId}__${tool.name}` : tool.name,
      displayName: tool.name,
      toolType,
      ...(toolType === 'mcp' && tool.serverId
        ? {
            mcp: {
              serverId: tool.serverId,
              serverName: tool.serverName ?? tool.serverId,
              toolName: tool.name,
              ...(tool.description ? { description: tool.description } : {})
            }
          }
        : {})
    }

    const execution: ToolExecutionState =
      status === 'streaming'
        ? { phase: 'streaming-input', ...(partialArguments ? { partialInput: partialArguments } : {}) }
        : status === 'invoking'
          ? { phase: 'running' }
          : status === 'done'
            ? {
                phase: 'done',
                output: isDeferredToolOutput(response)
                  ? { storage: 'deferred', ref: response }
                  : { storage: 'inline', raw: response, isError: false }
              }
            : status === 'error'
              ? { phase: 'error', output: { storage: 'inline', raw: response, isError: true } }
              : status === 'cancelled'
                ? approval?.approved === false
                  ? { phase: 'denied', ...(approval.reason ? { reason: approval.reason } : {}) }
                  : { phase: 'aborted' }
                : { phase: 'awaiting-approval' }

    return {
      id: overrides.id ?? 'test-tool-1',
      identity,
      input: overrides.arguments,
      execution,
      ...(approval ? { approval } : {}),
      ...(overrides.canonicalTool ? { canonical: overrides.canonicalTool } : {}),
      turnEnded: false
    }
  }

  describe('isValidAgentToolsType', () => {
    it('should return true for valid tool types', () => {
      expect(isValidAgentToolsType('Read')).toBe(true)
      expect(isValidAgentToolsType('Bash')).toBe(true)
      expect(isValidAgentToolsType('Agent')).toBe(true)
      expect(isValidAgentToolsType('TaskCreate')).toBe(true)
    })

    it('should return false for invalid tool types', () => {
      expect(isValidAgentToolsType('InvalidTool')).toBe(false)
      expect(isValidAgentToolsType('')).toBe(false)
      expect(isValidAgentToolsType(null)).toBe(false)
      expect(isValidAgentToolsType(undefined)).toBe(false)
    })
  })

  it.each(['session_create', 'session_send'])('opens the %s receiver independently of its disclosure', async (name) => {
    const user = userEvent.setup()
    const navigateToRoute = vi.fn()
    mockMessageListActions.mockReturnValue({ navigateToRoute })
    const view = createToolResponse({
      tool: { name, type: 'mcp', serverId: 'cherry-tools' },
      status: 'done',
      arguments: { title: 'Build', message: 'Run checks', target_session_id: 'requested' },
      response:
        name === 'session_create'
          ? { ok: true, sessionId: 'created' }
          : { ok: true, delivery: { receiver: { sessionId: 'receiver' }, receiverSnapshot: { sessionName: 'Build' } } }
    })
    render(<AgentExecutionTimeline view={view} />)
    const link = screen.getByRole('link', { name: /Build/ })
    const toggle = screen.getByRole('button', { expanded: false })
    await user.click(link)
    expect(navigateToRoute).toHaveBeenCalledWith({
      path: '/app/agents',
      query: { sessionId: name === 'session_create' ? 'created' : 'receiver' }
    })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await user.click(toggle)
    expect(await screen.findByText('Run checks')).toBeInTheDocument()
    expect(navigateToRoute).toHaveBeenCalledTimes(1)
    link.focus()
    await user.keyboard('{Enter}')
    expect(navigateToRoute).toHaveBeenCalledTimes(2)
  })

  describe('streaming tool rendering', () => {
    it('should render dedicated tool renderer with partial arguments during streaming', () => {
      const toolResponse = createToolResponse({
        tool: { id: 'Read', name: 'Read', description: 'Read a file', type: 'provider' },
        status: 'streaming',
        partialArguments: '{"file_path": "/test.ts"'
      })

      render(<AgentExecutionTimeline view={toolResponse} />)

      // Should render the DEDICATED ReadTool component, not StreamingToolContent
      // ReadTool uses a friendly activity label, not just the raw tool name
      expect(screen.getByText('Viewing')).toBeInTheDocument()
      // Should show the filename from partial args
      expect(screen.getByText('test.ts', { selector: ':not([data-testid="tooltip-content"])' })).toBeInTheDocument()
    })

    it('should pass parsed partial arguments to dedicated tool renderer', () => {
      const toolResponse = createToolResponse({
        tool: { id: 'Read', name: 'Read', description: 'Read a file', type: 'provider' },
        status: 'streaming',
        partialArguments: '{"file_path": "/path/to/myfile.ts", "offset": 10'
      })

      render(<AgentExecutionTimeline view={toolResponse} />)

      // Should use dedicated ReadTool renderer
      expect(screen.getByText('Viewing')).toBeInTheDocument()
      // Ignore the tooltip text emitted by the tooltip mock.
      expect(screen.getByText('myfile.ts', { selector: ':not([data-testid="tooltip-content"])' })).toBeInTheDocument()
    })
  })

  describe('completed tool rendering', () => {
    it.each([
      ['Read', 'View'],
      ['Edit', 'Modify'],
      ['Write', 'Write']
    ])('gives the completed %s path only the space left after its label', async (name, label) => {
      const openArtifactFile = vi.fn()
      mockMessageListActions.mockReturnValue({ openArtifactFile })
      const path = `/workspace/${'long-directory-name/'.repeat(8)}settings.ts`
      const toolResponse = createToolResponse({
        tool: { name, type: 'provider' },
        status: 'done',
        arguments: { file_path: path, content: 'after', old_string: 'before', new_string: 'after' },
        response: 'Done'
      })

      render(<AgentExecutionTimeline view={toolResponse} />)

      expect(screen.getByText(label)).toHaveClass('truncate')
      const link = screen.getByRole('link', { name: 'settings.ts' })
      // A content-sized flex basis lets the path shrink the action label.
      expect(link.parentElement).toHaveClass('basis-0', 'min-w-0', 'truncate')
      await userEvent.setup().click(link)
      expect(openArtifactFile).toHaveBeenCalledWith(path)
    })

    it.each([
      ['before', 'after', 'settings.ts:42', { line: 42 }],
      ['before', 'first\r\nsecond', 'settings.ts:42-43', { line: 42, endLine: 43 }]
    ] as const)('opens the changed lines in the updated file for %s → %s', async (before, after, label, location) => {
      const openArtifactFile = vi.fn()
      mockMessageListActions.mockReturnValue({ openArtifactFile })
      const filePath = '/workspace/settings.ts'
      const view = createToolResponse({
        tool: { name: 'Edit', type: 'provider' },
        status: 'done',
        canonicalTool: {
          kind: 'edit',
          filePath,
          oldStartLine: 30,
          newStartLine: 41,
          oldString: `context\n${before}\nend`,
          newString: `context\r\n${after}\r\nend`
        }
      })

      render(<AgentExecutionTimeline view={view} />)
      const link = screen.getByRole('link')
      expect(link.textContent).toBe(label)
      await userEvent.setup().click(link)
      expect(openArtifactFile).toHaveBeenCalledWith(filePath, location)
    })

    it.each([
      { oldString: 'before', newString: 'after', replaceAll: true },
      { oldString: 'keep\nremoved\nend', newString: 'keep\nend' }
    ])('omits a misleading Edit location for $oldString', (edit) => {
      mockMessageListActions.mockReturnValue({ openArtifactFile: vi.fn() })
      const view = createToolResponse({
        tool: { name: 'Edit', type: 'provider' },
        status: 'done',
        canonicalTool: { kind: 'edit', filePath: '/workspace/settings.ts', newStartLine: 41, ...edit }
      })
      render(<AgentExecutionTimeline view={view} />)
      expect(screen.getByRole('link').textContent).toBe('settings.ts')
    })

    it.each(['Grep', 'Glob'])('keeps the %s directory link reachable beside a long pattern', async (name) => {
      const openPath = vi.fn()
      mockMessageListActions.mockReturnValue({ openPath })
      const path = '/workspace/search-directory'
      const pattern = `${'long-pattern'.repeat(30)}*`
      const resultPath = `${path}/match.ts`
      const toolResponse = createToolResponse({
        tool: { name, type: 'provider' },
        status: 'done',
        arguments: { path, pattern },
        response: name === 'Grep' ? `${resultPath}:1:match` : resultPath
      })

      render(<AgentExecutionTimeline view={toolResponse} />)

      const trigger = screen.getByRole('button', { name: (label) => label.includes(pattern) })
      const link = screen.getByRole('link', { name: 'search-directory' })
      // The pattern's natural width can consume the entire row if the trigger uses it as a flex basis.
      expect(trigger).toHaveClass('flex-1', 'max-w-max')
      expect(link.parentElement).toHaveClass('grow', 'basis-0')
      await userEvent.setup().click(link)
      expect(openPath).toHaveBeenCalledWith(path)
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
    })

    const windowsPath = String.raw`D:\work space\qa-permission.txt`
    it.each(['Read', 'Write', 'Edit', 'MultiEdit'])('shows the Windows file label in a completed %s card', (name) => {
      const toolResponse = createToolResponse({
        tool: { id: name, name, description: 'Access a file', type: 'provider' },
        status: 'done',
        arguments: {
          file_path: windowsPath,
          content: 'written',
          old_string: 'before',
          new_string: 'after',
          edits: [{ old_string: 'before', new_string: 'after' }]
        },
        response: { content: [{ type: 'text', text: 'written' }] }
      })
      render(<AgentExecutionTimeline view={toolResponse} />)
      expect(
        screen.getByText('qa-permission.txt', {
          selector: ':not([data-testid="tooltip-content"])'
        })
      ).toBeVisible()
      expect(screen.getByTestId('tooltip-content')).toHaveTextContent(windowsPath)
    })

    it('does not duplicate an ExitPlanMode plan repeated in the tool result', () => {
      const plan = '# Release plan\n\n1. Run the focused tests'
      const toolResponse = createToolResponse({
        tool: { id: 'ExitPlanMode', name: 'ExitPlanMode', description: 'Exit plan mode', type: 'provider' },
        status: 'done',
        arguments: { plan },
        response: { plan, isAgent: false }
      })

      render(<AgentExecutionTimeline view={toolResponse} />)
      expect(screen.queryByRole('button', { name: /Allow/ })).toBeNull()

      expect(screen.getAllByText('Release plan')).toHaveLength(1)
      expect(screen.getAllByText('Run the focused tests')).toHaveLength(1)
    })

    it('does not duplicate an ExitPlanMode plan that differs only by surrounding whitespace', () => {
      const plan = '# Release plan\n\n1. Run the focused tests'
      const toolResponse = createToolResponse({
        tool: { id: 'ExitPlanMode', name: 'ExitPlanMode', description: 'Exit plan mode', type: 'provider' },
        status: 'done',
        arguments: { plan: `${plan}   ` },
        response: { plan: `  ${plan}\n`, isAgent: false }
      })

      render(<AgentExecutionTimeline view={toolResponse} />)
      expect(screen.queryByRole('button', { name: /Allow/ })).toBeNull()

      expect(screen.getAllByText('Release plan')).toHaveLength(1)
      expect(screen.getAllByText('Run the focused tests')).toHaveLength(1)
    })

    it('renders dsh skill names and text-block results through the Skill card', () => {
      const toolResponse = createToolResponse({
        tool: { id: 'Skill', name: 'Skill', description: 'Load a skill', type: 'provider' },
        status: 'done',
        arguments: { name: 'design-review' },
        response: [{ type: 'text', text: 'Loaded design review instructions' }]
      })

      render(<AgentExecutionTimeline view={toolResponse} />)
      expect(screen.getByText('design-review')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button'))

      expect(screen.getByTestId('collapse-content-Skill')).toHaveTextContent('Loaded design review instructions')
    })

    it('keeps Pi Durable reads path-only even with inline output', async () => {
      const toolResponse = projectToolCall({
        type: 'dynamic-tool',
        toolCallId: 'durable-read',
        toolName: 'read',
        state: 'output-available',
        input: { path: 'src/externalApp.cpp' },
        output: { content: [{ type: 'text', text: 'int result = 42;' }], isError: false },
        callProviderMetadata: {
          cherry: {
            transport: 'pi-agent',
            canonicalTool: {
              kind: 'read',
              rawName: 'read',
              filePath: 'src/externalApp.cpp',
              output: { content: [{ type: 'text', text: 'int result = 42;' }], isError: false }
            }
          }
        }
      })!

      render(<ToolPartRenderer view={toolResponse} />)

      expect(
        await screen.findByText('externalApp.cpp', { selector: ':not([data-testid="tooltip-content"])' })
      ).toBeVisible()
      expect(screen.queryByText('int result = 42;')).toBeNull()
      expect(screen.queryByRole('button', { expanded: false })).toBeNull()
    })

    it('never fetches deferred Read contents or flags unavailable storage as execution failure', async () => {
      const toolResponse = createToolResponse({
        tool: { id: 'Read', name: 'Read', description: 'Read a file', type: 'provider' },
        status: 'done',
        arguments: { file_path: '/test.ts' },
        response: { $deferredToolResult: { topicId: 'topic-1', messageId: 'message-1', toolCallId: 'call-defer-1' } }
      })
      render(<ToolPartRenderer view={toolResponse} />)
      expect(await screen.findByText('test.ts', { selector: ':not([data-testid="tooltip-content"])' })).toBeVisible()
      expect(screen.queryByRole('button', { expanded: false })).toBeNull()
      expect(mockGetToolResult).not.toHaveBeenCalled()
      expect(screen.queryByText('Error')).toBeNull()
    })

    it('does not treat a small or empty output as deferred', async () => {
      const toolResponse = createToolResponse({
        tool: { id: 'Read', name: 'Read', description: 'Read a file', type: 'provider' },
        status: 'done',
        arguments: { file_path: '/empty.ts' },
        response: ''
      })

      render(<ToolPartRenderer view={toolResponse} />)

      expect(screen.queryByRole('button', { expanded: false })).not.toBeInTheDocument()
      expect(screen.queryByRole('button')).toBeNull()
      expect(mockGetToolResult).not.toHaveBeenCalled()
    })

    it('keeps Read failure details behind the disclosure', async () => {
      const errorText = "ENOENT: no such file or directory, open '/nonexistent.ts'"
      const toolResponse = createToolResponse({
        tool: { id: 'Read', name: 'Read', description: 'Read a file', type: 'provider' },
        status: 'error',
        arguments: { file_path: '/nonexistent.ts' },
        response: { isError: true, content: [{ type: 'text', text: errorText }] }
      })

      render(<AgentExecutionTimeline view={toolResponse} />)

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { expanded: false }))
      expect(await screen.findByRole('alert')).toHaveTextContent(errorText)
    })

    it('renders the Write target path as a clickable link once the write completes', () => {
      const openArtifactFile = vi.fn()
      mockMessageListActions.mockReturnValue({ openArtifactFile })
      const toolResponse = createToolResponse({
        tool: { id: 'Write', name: 'Write', description: 'Write a file', type: 'provider' },
        status: 'done',
        arguments: { file_path: '/tmp/game.html', content: '<html></html>' },
        response: 'File written'
      })

      render(<AgentExecutionTimeline view={toolResponse} />)

      const link = screen.getByRole('link', { name: 'game.html' })
      expect(link).toBeInTheDocument()
      fireEvent.click(link)
      expect(openArtifactFile).toHaveBeenCalledWith('/tmp/game.html')
    })

    it('opens a completed OpenCode write when its receipt contains metadata only', () => {
      const openArtifactFile = vi.fn()
      mockMessageListActions.mockReturnValue({ openArtifactFile })
      const filePath = '/repo/settings.ts'
      const view = projectToolCall({
        type: 'dynamic-tool',
        toolCallId: 'oc-write',
        toolName: 'write',
        state: 'output-available',
        input: { path: filePath, content: 'ok' },
        output: { metadata: { truncated: false } },
        callProviderMetadata: { cherry: { canonicalTool: { kind: 'write', status: 'completed', filePath } } }
      })!
      render(<AgentExecutionTimeline view={view} />)
      fireEvent.click(screen.getByRole('link', { name: 'settings.ts' }))
      expect(openArtifactFile).toHaveBeenCalledWith(filePath)
    })

    it('keeps the Write target path non-interactive while the file is still being written', () => {
      const openArtifactFile = vi.fn()
      mockMessageListActions.mockReturnValue({ openArtifactFile })
      const toolResponse = createToolResponse({
        tool: { id: 'Write', name: 'Write', description: 'Write a file', type: 'provider' },
        status: 'streaming',
        partialArguments: '{"file_path": "/tmp/game.html", "content": "<html>'
      })

      render(<AgentExecutionTimeline view={toolResponse} />)

      expect(screen.getByText('game.html')).toBeInTheDocument()
      expect(screen.queryByRole('link', { name: 'game.html' })).not.toBeInTheDocument()
      fireEvent.click(screen.getByText('game.html'))
      expect(openArtifactFile).not.toHaveBeenCalled()
    })

    it('renders Write error details on the error status tooltip', () => {
      const errorText = "EROFS: read-only file system, open '/plane.html'"
      const toolResponse = createToolResponse({
        tool: { id: 'Write', name: 'Write', description: 'Write a file', type: 'provider' },
        status: 'error',
        arguments: { file_path: '/plane.html', content: '<html></html>' },
        response: { isError: true, content: [{ type: 'text', text: errorText }] }
      })

      render(<AgentExecutionTimeline view={toolResponse} />)

      expect(screen.getByText('plane.html')).toBeInTheDocument()
      expect(screen.getAllByTestId('tooltip-content').some((element) => element.textContent === errorText)).toBe(true)
    })

    it('keeps the Write target path non-interactive when the write failed', () => {
      const openArtifactFile = vi.fn()
      mockMessageListActions.mockReturnValue({ openArtifactFile })
      const toolResponse = createToolResponse({
        tool: { id: 'Write', name: 'Write', description: 'Write a file', type: 'provider' },
        status: 'error',
        arguments: { file_path: '/plane.html', content: '<html></html>' },
        response: { isError: true, content: [{ type: 'text', text: 'EROFS: read-only file system' }] }
      })

      render(<AgentExecutionTimeline view={toolResponse} />)

      expect(screen.getByText('plane.html')).toBeInTheDocument()
      expect(screen.queryByRole('link', { name: 'plane.html' })).not.toBeInTheDocument()
      fireEvent.click(screen.getByText('plane.html'))
      expect(openArtifactFile).not.toHaveBeenCalled()
    })
  })

  describe('pending without streaming', () => {
    it('retains the chosen interview action when a completed question with no answers is reopened', () => {
      const questions = [{ question: 'Choose a database', header: 'Database', options: [], multiSelect: false }]
      const toolResponse = createToolResponse({
        tool: { id: 'AskUserQuestion', name: 'AskUserQuestion', description: 'Ask user', type: 'provider' },
        status: 'done',
        toolCallId: 'call-plan-interview',
        arguments: { responseMode: 'native-request', questions },
        response: { questions, answers: {}, interviewAction: 'skip-interview' }
      })
      render(<AgentExecutionTimeline view={toolResponse} />)
      expect(screen.getByText('Skip interview and plan')).toBeVisible()
    })

    it('shows a completed AskUserQuestion message card when no answer was submitted', () => {
      const toolResponse = createToolResponse({
        tool: { id: 'AskUserQuestion', name: 'AskUserQuestion', description: 'Ask user', type: 'provider' },
        status: 'done',
        toolCallId: 'call-ask',
        arguments: {
          questions: [
            {
              question: 'Choose logger',
              header: 'Logger',
              options: [{ label: 'Winston' }, { label: 'Pino' }],
              multiSelect: false
            }
          ]
        }
      })

      render(<AgentExecutionTimeline view={toolResponse} />)

      expect(screen.getByText('Questions from Agent')).toBeInTheDocument()
      expect(screen.queryByText('Choose logger')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button'))
      expect(screen.getByText('Choose logger')).toBeVisible()
    })

    it('shows the denied outcome instead of an unanswered AskUserQuestion card', () => {
      const toolResponse = createToolResponse({
        tool: { id: 'AskUserQuestion', name: 'AskUserQuestion', description: 'Ask user', type: 'provider' },
        status: 'cancelled',
        toolCallId: 'call-ask-denied',
        arguments: {
          questions: [
            {
              question: 'Choose logger',
              header: 'Logger',
              options: [{ label: 'Winston' }, { label: 'Pino' }],
              multiSelect: false
            }
          ]
        },
        approval: { approved: false, reason: 'Need more context first' }
      })

      render(<AgentExecutionTimeline view={toolResponse} />)

      expect(screen.getByText('Denied')).toBeInTheDocument()
      expect(screen.getByText('Need more context first')).toBeInTheDocument()
      expect(screen.queryByText('Questions from Agent')).not.toBeInTheDocument()
      expect(screen.queryByText('Choose logger')).not.toBeInTheDocument()
    })

    it('shows AskUserQuestion answers from tool output when input only has questions', () => {
      const questions = [
        {
          question: 'Choose logger',
          header: 'Logger',
          options: [{ label: 'Winston' }, { label: 'Pino' }],
          multiSelect: false
        }
      ]
      const toolResponse = createToolResponse({
        tool: { id: 'AskUserQuestion', name: 'AskUserQuestion', description: 'Ask user', type: 'provider' },
        status: 'done',
        toolCallId: 'call-ask',
        arguments: { questions },
        response: {
          questions,
          answers: { 'Choose logger': 'Winston' }
        }
      })

      render(<AgentExecutionTimeline view={toolResponse} />)

      expect(screen.queryByText('Winston')).not.toBeInTheDocument()
      fireEvent.click(screen.getAllByRole('button')[0])
      expect(screen.getByText('Winston')).toBeInTheDocument()
      expect(screen.getByText('Winston')).toBeVisible()
    })

    it('shows optimistic AskUserQuestion answers before persisted tool data arrives', () => {
      const questions = [
        {
          question: 'Choose logger',
          header: 'Logger',
          options: [{ label: 'Winston' }, { label: 'Pino' }],
          multiSelect: false
        }
      ]
      const toolResponse = createToolResponse({
        tool: { id: 'AskUserQuestion', name: 'AskUserQuestion', description: 'Ask user', type: 'provider' },
        status: 'pending',
        toolCallId: 'call-ask',
        arguments: { questions }
      })

      mockPartsMap.mockReturnValue({
        msg1: [
          {
            type: 'tool-AskUserQuestion',
            toolName: 'AskUserQuestion',
            toolCallId: toolResponse.identity.toolCallId,
            state: 'approval-requested',
            approval: { id: 'approval-ask' },
            input: toolResponse.input
          }
        ]
      })

      render(
        <AskUserQuestionOptimisticInputProvider
          value={{
            'call-ask': {
              questions,
              answers: { 'Choose logger': 'Winston' }
            }
          }}>
          <AgentExecutionTimeline view={toolResponse} />
        </AskUserQuestionOptimisticInputProvider>
      )

      expect(screen.getByText('Questions from Agent')).toBeInTheDocument()
      expect(screen.queryByText('Winston')).not.toBeInTheDocument()
      fireEvent.click(screen.getAllByRole('button')[0])
      expect(screen.getByText('Winston')).toBeVisible()
    })

    it('renders builtin AskUserQuestion tool names through ToolPartRenderer', async () => {
      const questions = [
        {
          question: 'Choose logger',
          header: 'Logger',
          options: [{ label: 'Winston' }, { label: 'Pino' }],
          multiSelect: false
        }
      ]
      const toolResponse = createToolResponse({
        tool: {
          id: 'call-ask',
          name: 'builtin_AskUserQuestion',
          description: 'Ask user',
          type: 'builtin'
        },
        status: 'done',
        toolCallId: 'call-ask',
        arguments: { questions, answers: { 'Choose logger': 'Winston' } }
      })

      render(<ToolPartRenderer view={toolResponse} />)

      expect(await screen.findByText('Questions from Agent')).toBeInTheDocument()
      fireEvent.click(screen.getAllByRole('button')[0])
      expect(screen.getByText('Winston')).toBeVisible()
    })
  })

  it('keeps a denied tool decision and its reason visible in history', () => {
    const toolResponse = createToolResponse({
      status: 'cancelled',
      arguments: { command: 'rm -rf build' },
      approval: { approved: false, reason: 'use a copy instead' }
    })

    render(<AgentExecutionTimeline view={toolResponse} />)

    expect(screen.getByText('Denied')).toBeInTheDocument()
    expect(screen.getByText('use a copy instead')).toBeInTheDocument()
  })

  describe('Agent and Assistant identity card', () => {
    function configToolResponse(
      serverId: string,
      name: string,
      response: unknown,
      status: 'done' | 'error' | 'invoking' = 'done'
    ): ToolCallView {
      return createToolResponse({
        id: `call-${name}`,
        toolCallId: `call-${name}`,
        tool: {
          id: `${serverId}__${name}`,
          name,
          type: 'mcp',
          serverId,
          serverName: serverId
        },
        status,
        response
      })
    }
    const structured = (output: Record<string, unknown>) => ({
      content: [{ type: 'text', text: JSON.stringify(output) }],
      structuredContent: output
    })
    const createdAgent = {
      ok: true,
      kind: 'agent',
      agentId: 'agent-created',
      name: 'Reviewer',
      emoji: '🧐',
      description: 'Reviews pull requests',
      summary: ['System Prompt: Review the diff.', 'Model: Other Model', 'Permission mode: Ask Before Acting'],
      highlights: ['Other Model', 'Ask Before Acting']
    }
    const createdAssistant = {
      ...createdAgent,
      kind: 'assistant',
      agentId: undefined,
      assistantId: 'assistant-created',
      name: 'Translator'
    }

    it('shows a new Agent as an Agent, with its highlighted settings instead of the full summary', () => {
      render(<ToolPartRenderer view={configToolResponse('assistant', 'create_agent', structured(createdAgent))} />)

      const card = screen.getByTestId('resource-identity-card')
      expect(within(card).getByText('🧐')).toBeInTheDocument()
      expect(within(card).getByText('Reviewer')).toBeInTheDocument()
      expect(within(card).getByText('Agent')).toBeInTheDocument()
      expect(within(card).getByText('Reviews pull requests')).toBeInTheDocument()
      expect(within(card).getByText('Other Model · Ask Before Acting')).toBeInTheDocument()
      expect(within(card).queryByText('System Prompt: Review the diff.')).not.toBeInTheDocument()
      expect(within(card).queryByText('Updated')).not.toBeInTheDocument()
    })

    it('shows a new Assistant as an Assistant', () => {
      render(
        <ToolPartRenderer view={configToolResponse('cherry-tools', 'assistant_create', structured(createdAssistant))} />
      )

      const card = screen.getByTestId('resource-identity-card')
      expect(within(card).getByText('Assistant')).toBeInTheDocument()
      expect(within(card).queryByText('Agent')).not.toBeInTheDocument()
    })

    // A create result saved before the tools reported highlights must still show what was set.
    it('falls back to the first summary lines for a create result without highlights', () => {
      const legacy = { ...createdAgent, highlights: undefined }
      render(<ToolPartRenderer view={configToolResponse('assistant', 'create_agent', structured(legacy))} />)

      expect(screen.getByTestId('resource-identity-card')).toHaveTextContent('Model: Other Model')
    })

    // `create_agent` returned only these fields before the tools reported a kind and an avatar.
    it('still shows an Agent created by the older create_agent result', () => {
      const older = { ok: true, agentId: 'agent-older', name: 'Older', model: 'wire::default-model' }
      render(<ToolPartRenderer view={configToolResponse('assistant', 'create_agent', structured(older))} />)

      const card = screen.getByTestId('resource-identity-card')
      expect(within(card).getByText('Older')).toBeInTheDocument()
      expect(within(card).getByText('Agent')).toBeInTheDocument()
    })

    // An Agent with an uploaded avatar still records an emoji, which the card must not show in its place.
    it("shows an updated Agent's uploaded avatar instead of its recorded emoji", () => {
      const defaultUseQuery = mockUseQuery.getMockImplementation()
      onTestFinished(() => {
        if (defaultUseQuery) mockUseQuery.mockImplementation(defaultUseQuery)
      })
      MockUseDataApiUtils.mockQueryData('/agents/:agentId', {
        id: 'agent-created',
        avatarSrc: 'file:///avatars/reviewer.webp'
      } as never)
      const updated = { ...createdAgent, emoji: '✨', summary: ['Reply language: English → Chinese'] }
      render(<ToolPartRenderer view={configToolResponse('cherry-tools', 'config_update', structured(updated))} />)

      const card = screen.getByTestId('resource-identity-card')
      expect(card.querySelector('img')).toHaveAttribute('src', 'file:///avatars/reviewer.webp')
      expect(within(card).queryByText('✨')).not.toBeInTheDocument()
    })

    // The card keeps one size however many fields changed; the current → new lines open on demand.
    it('shows an update as a change count that opens each change as current → new', async () => {
      const user = userEvent.setup()
      const navigateToRoute = vi.fn()
      const updated = {
        ...createdAgent,
        summary: ['Model: Default Model → Other Model', 'Reply language: Chinese → English'],
        highlights: undefined
      }
      mockMessageListActions.mockReturnValue({ navigateToRoute })
      render(<ToolPartRenderer view={configToolResponse('assistant', 'update_agent', structured(updated))} />)

      const card = screen.getByTestId('resource-identity-card')
      expect(within(card).getByText('Updated')).toBeInTheDocument()
      expect(within(card).queryByText('Model: Default Model → Other Model')).not.toBeInTheDocument()

      await user.click(within(card).getByRole('button', { name: 'Changed 2 settings' }))

      expect(within(card).getByText('Model: Default Model → Other Model')).toBeInTheDocument()
      expect(within(card).getByText('Reply language: Chinese → English')).toBeInTheDocument()
      expect(navigateToRoute).not.toHaveBeenCalled()
      expect(within(card).getByRole('button', { name: 'Start conversation: Reviewer' })).toBeInTheDocument()
    })

    it("opens the Agent's conversation from the card and from its button", async () => {
      const user = userEvent.setup()
      const navigateToRoute = vi.fn()
      mockMessageListActions.mockReturnValue({ navigateToRoute })
      render(<ToolPartRenderer view={configToolResponse('assistant', 'create_agent', structured(createdAgent))} />)

      await user.click(screen.getByText('Reviewer'))
      await user.click(screen.getByRole('button', { name: 'Start conversation: Reviewer' }))

      expect(navigateToRoute).toHaveBeenCalledTimes(2)
      expect(navigateToRoute).toHaveBeenNthCalledWith(1, { path: '/app/agents', query: { agentId: 'agent-created' } })
      expect(navigateToRoute).toHaveBeenNthCalledWith(2, { path: '/app/agents', query: { agentId: 'agent-created' } })
    })

    it('stays in the conversation when a click ends a text selection on the card', async () => {
      const user = userEvent.setup()
      const navigateToRoute = vi.fn()
      mockMessageListActions.mockReturnValue({ navigateToRoute })
      const selection = vi.spyOn(window, 'getSelection').mockReturnValue({ isCollapsed: false } as Selection)
      render(<ToolPartRenderer view={configToolResponse('assistant', 'create_agent', structured(createdAgent))} />)

      await user.click(screen.getByText('Reviews pull requests'))
      selection.mockRestore()

      expect(navigateToRoute).not.toHaveBeenCalled()
    })

    // The chat page renders nothing for a bare `?assistantId=` entry, so the card must land on a topic.
    it.each([
      ['an empty topic for a created Assistant without one', null, 'topic-placeholder'],
      ["a created Assistant's latest topic", { id: 'topic-latest' }, 'topic-latest']
    ])('opens %s', async (_name, latest, topicId) => {
      const user = userEvent.setup()
      const navigateToRoute = vi.fn()
      mockMessageListActions.mockReturnValue({ navigateToRoute })
      MockDataApiUtils.setCustomResponse('/topics/latest', 'GET', { topic: latest })
      MockDataApiUtils.setCustomResponse('/topics/reusable-placeholder', 'POST', {
        topic: { id: 'topic-placeholder' },
        created: true
      })
      render(
        <ToolPartRenderer view={configToolResponse('cherry-tools', 'assistant_create', structured(createdAssistant))} />
      )

      await user.click(screen.getByRole('button', { name: 'Start conversation: Translator' }))

      await waitFor(() => expect(navigateToRoute).toHaveBeenCalledWith({ path: '/app/chat', query: { topicId } }))
    })

    it('opens the edit dialog for the changed resource without also navigating', async () => {
      const user = userEvent.setup()
      const navigateToRoute = vi.fn()
      mockMessageListActions.mockReturnValue({ navigateToRoute })
      const opened = vi.fn()
      const unsubscribe = EventEmitter.on(EVENT_NAMES.OPEN_RESOURCE_EDIT_DIALOG, opened)
      try {
        render(<ToolPartRenderer view={configToolResponse('assistant', 'update_agent', structured(createdAgent))} />)

        expect(screen.getByText('Updated')).toBeInTheDocument()
        await user.click(screen.getByRole('button', { name: 'Adjust settings: Reviewer' }))
      } finally {
        unsubscribe()
      }

      expect(opened).toHaveBeenCalledWith({ kind: 'agent', id: 'agent-created' })
      expect(navigateToRoute).not.toHaveBeenCalled()
    })

    it("offers no conversation to open after the Agent changed its own settings, since that's this one", () => {
      mockMessageListActions.mockReturnValue({ navigateToRoute: vi.fn() })
      render(<ToolPartRenderer view={configToolResponse('cherry_tools', 'config_update', structured(createdAgent))} />)

      expect(screen.getByRole('button', { name: 'Adjust settings: Reviewer' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Start conversation: Reviewer' })).not.toBeInTheDocument()
    })

    it.each([
      ['a failed call', 'error' as const, { isError: true, content: [{ type: 'text', text: 'Unknown skill ID: x' }] }],
      ['a pending call', 'invoking' as const, undefined]
    ])('leaves %s to the regular tool rendering', (_case, status, response) => {
      const toolResponse = configToolResponse('assistant', 'create_agent', response, status)

      expect(agentInlineResultPresentationRegistry.renderResult(toolResponse)).toBeUndefined()
    })
  })

  describe('assistant prepare_diagnostic_report tool rendering', () => {
    const preparedResponse: ToolCallView = createToolResponse({
      id: 'call-prepare-report',
      toolCallId: 'call-prepare-report',
      tool: {
        id: 'assistant__mcp__assistant__prepare_diagnostic_report',
        name: 'prepare_diagnostic_report',
        description: 'Prepare diagnostic report',
        type: 'mcp',
        serverId: 'assistant',
        serverName: 'assistant'
      },
      status: 'done',
      response: {
        content: [{ type: 'text', text: 'Diagnostic report draft prepared.' }],
        structuredContent: { ok: true, description: 'Draft from this tool call' }
      }
    })

    it('opens the report launcher with this tool call draft', async () => {
      const user = userEvent.setup()
      const openReport = vi.fn()
      const navigateToRoute = vi.fn()
      mockMessageListActions.mockReturnValue({ navigateToRoute, openDiagnosticReport: openReport })

      render(<ToolPartRenderer view={preparedResponse} />)

      expect(screen.getByText('An editable description is ready.')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Review diagnostic report' }))
      expect(openReport).toHaveBeenCalledWith('Draft from this tool call')
      expect(navigateToRoute).not.toHaveBeenCalled()
      expect(mockGetToolResult).not.toHaveBeenCalled()
    })

    it('shows the prepared state without a dead action when no launcher is available', () => {
      render(<ToolPartRenderer view={preparedResponse} />)

      expect(screen.getByText('An editable description is ready.')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Review diagnostic report' })).not.toBeInTheDocument()
    })
  })

  describe('navigate tool rendering', () => {
    it('routes navigate tool clicks through message list action', () => {
      const navigateToRoute = vi.fn()
      mockMessageListActions.mockReturnValue({ navigateToRoute })
      const view = projectToolCall({
        type: 'dynamic-tool',
        toolName: 'mcp__assistant__navigate',
        toolCallId: 'nav-call-1',
        state: 'output-available',
        input: {
          path: '/app/agents',
          query: { sessionId: 'session-1' }
        },
        output: 'Navigate link created: /app/agents'
      } as unknown as CherryMessagePart)!

      render(<ToolPartRenderer view={view} />)

      expect(screen.getByText(/Agents/)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button'))

      expect(navigateToRoute).toHaveBeenCalledWith({
        path: '/app/agents',
        query: { sessionId: 'session-1' }
      })
    })
  })

  describe('meta tool rendering', () => {
    it('renders and expands tool_search results', async () => {
      const toolResponse = createToolResponse({
        id: 'meta-tool-search',
        tool: {
          id: 'tool_search',
          name: 'tool_search',
          description: 'Search deferred tools',
          type: 'provider'
        },
        status: 'done',
        arguments: { namespace: 'mcp:tavily' },
        response: {
          matchedNamespaces: [
            {
              namespace: 'mcp:tavily',
              tools: [{ name: 'tavily_search' }]
            }
          ]
        }
      })

      render(<ToolPartRenderer view={toolResponse} />)

      fireEvent.click(screen.getByRole('button'))
      expect(await screen.findByText('tavily_search')).toBeInTheDocument()
    })

    it('shows tool_invoke input params flat without nesting a second tool card', async () => {
      const toolResponse = createToolResponse({
        id: 'meta-tool-invoke',
        tool: { id: 'tool_invoke', name: 'tool_invoke', description: 'Invoke a tool', type: 'provider' },
        status: 'error',
        arguments: { name: 'mcp__CherryPython__pythonExecute', params: { code: 'print(1)' } },
        response: { isError: true, content: [{ type: 'text', text: 'boom' }] }
      })

      render(<ToolPartRenderer view={toolResponse} />)

      // Outer header names the inner tool (raw mcp__ form).

      fireEvent.click(screen.getByRole('button'))

      // Input params are visible flat — no second expand needed.
      expect(await screen.findByText('code')).toBeInTheDocument()
      expect(screen.getByText('print(1)')).toBeInTheDocument()
      // No nested inner tool card (its header would format the name as `Server:tool`).
    })
  })

  describe('agent tool flow action', () => {
    it('uses the assigned agent avatar and keeps a stable fallback for ambiguous roles', () => {
      const original = mockUseQuery.getMockImplementation()
      onTestFinished(() => {
        if (original) mockUseQuery.mockImplementation(original)
      })
      MockUseDataApiUtils.mockQueryData('/agents', {
        items: [
          { id: 'reviewer', name: 'Review', avatarSrc: 'file:///review.webp' },
          { id: 'other', name: 'Review', avatarSrc: 'file:///other.webp' },
          { id: 'author', name: 'Author', configuration: { avatar: '✨' } }
        ]
      } as never)
      mockMessageListActions.mockReturnValue({ openAgentToolFlow: vi.fn() })
      const task = (args: Record<string, string>) => (
        <AgentExecutionTimeline
          view={createToolResponse({
            tool: { id: 'Agent', name: 'Agent', description: 'Run subagent', type: 'provider' },
            status: 'done',
            arguments: { description: 'Review changes', ...args },
            response: 'ok'
          })}
        />
      )
      const { container, rerender } = render(task({ agentId: 'reviewer', subagent_type: 'Review' }))
      expect(container.querySelector('img')).toHaveAttribute('src', 'file:///review.webp')
      rerender(task({ subagent_type: 'Author' }))
      expect(container).toHaveTextContent('✨')
      rerender(task({ subagent_type: 'Review' }))
      expect(container.querySelector('img')).toBeNull()
      const fallback = () => container.querySelector('[data-cherry-ip-outfit]')?.getAttribute('data-cherry-ip-outfit')
      const outfit = fallback()
      expect(outfit).toBeTruthy()
      rerender(task({ description: 'Updated description' }))
      expect(fallback()).toBe(outfit)
    })

    it.each(['Task', 'Agent'])(
      'shows the requested model and routes a nested %s click through the renderer chain',
      async (toolName) => {
        const openAgentToolFlow = vi.fn()
        mockMessageListActions.mockReturnValue({ openAgentToolFlow })
        const toolResponse = createToolResponse({
          tool: { id: toolName, name: toolName, description: 'Run subagent', type: 'provider' },
          status: 'done',
          arguments: {
            description: 'Inspect renderer',
            prompt: 'Check the message renderer',
            model: '  OpenRouter Claude Sonnet 4.5  '
          },
          response: 'ok'
        })

        render(<ToolBlockGroupContent items={[{ id: 'agent-group', view: toolResponse }]} />)

        const row = screen.getByRole('button', { name: /Inspect renderer/, pressed: false })
        expect(within(row).getByText('Requested model: OpenRouter Claude Sonnet 4.5')).toBeVisible()
        await userEvent.setup().click(row)

        expect(openAgentToolFlow).toHaveBeenCalledWith({
          toolCallId: 'call-123',
          toolName,
          title: 'Inspect renderer'
        })
      }
    )

    it('shows child progress after its launch tool returns and opens the same right-pane flow', async () => {
      const openAgentToolFlow = vi.fn()
      mockMessageListActions.mockReturnValue({ openAgentToolFlow })
      const response = createToolResponse({
        tool: { id: 'Agent', name: 'Agent', description: 'Run subagent', type: 'provider' },
        status: 'done',
        arguments: { description: 'Inspect renderer', model: 'Anthropic Claude Sonnet 4.5' },
        response: { status: 'async_launched', taskId: 'child' }
      })
      const started = {
        type: 'data-agent-task-event',
        data: { event: 'started', taskId: 'child', toolUseId: 'call-123', status: 'in_progress' }
      } as CherryMessagePart
      const completed = {
        type: 'data-agent-task-event',
        data: { event: 'notification', taskId: 'child', status: 'completed' }
      } as CherryMessagePart
      const withParts = (parts: CherryMessagePart[]) => (
        <SubagentStatusProvider messageIds={['reply']} rows={{ reply: parts }}>
          <AgentExecutionTimeline view={response} />
        </SubagentStatusProvider>
      )
      const { rerender } = render(withParts([started]))
      expect(screen.getByText('message.tools.status.running')).toBeVisible()
      expect(
        within(screen.getByRole('button', { name: /Inspect renderer/ })).getByText(
          'Requested model: Anthropic Claude Sonnet 4.5'
        )
      ).toBeVisible()
      await userEvent.setup().click(screen.getByRole('button', { name: /Inspect renderer/ }))
      expect(openAgentToolFlow).toHaveBeenCalledWith({
        toolCallId: 'call-123',
        toolName: 'Agent',
        title: 'Inspect renderer'
      })
      rerender(withParts([started, completed]))
      expect(screen.getByText('common.completed')).toBeVisible()
      expect(
        within(screen.getByRole('button', { name: /Inspect renderer/ })).getByText(
          'Requested model: Anthropic Claude Sonnet 4.5'
        )
      ).toBeVisible()
      expect(screen.queryByText('message.tools.status.running')).toBeNull()
      mockMessageListActions.mockReturnValue({
        openAgentToolFlow,
        isAgentToolFlowActive: (id: string) => id === 'call-123'
      })
      rerender(withParts([started, completed]))
      expect(screen.getByRole('button', { name: /Inspect renderer/ })).toHaveAttribute('aria-pressed', 'true')
      mockMessageListActions.mockReturnValue({ openAgentToolFlow, isAgentToolFlowActive: () => false })
      rerender(withParts([started, completed]))
      expect(screen.getByRole('button', { name: /Inspect renderer/ })).toHaveAttribute('aria-pressed', 'false')
    })

    it('keeps concurrent calls bound to their own requested model and tool call', async () => {
      const openAgentToolFlow = vi.fn()
      mockMessageListActions.mockReturnValue({ openAgentToolFlow })
      const calls = [
        { id: 'first', title: 'Inspect main', model: 'OpenRouter Claude Sonnet 4.5' },
        { id: 'second', title: 'Inspect renderer', model: 'Anthropic Claude Sonnet 4.5' }
      ]
      render(
        <>
          {calls.map(({ id, title, model }) => (
            <AgentExecutionTimeline
              key={id}
              view={createToolResponse({
                id,
                toolCallId: id,
                tool: { id: 'Agent', name: 'Agent', description: 'Run subagent', type: 'provider' },
                status: 'invoking',
                arguments: { description: title, model }
              })}
            />
          ))}
        </>
      )
      const user = userEvent.setup()
      for (const { id, title, model } of calls) {
        const row = screen.getByRole('button', { name: new RegExp(title) })
        expect(within(row).getByText(`Requested model: ${model}`)).toBeVisible()
        expect(within(row).queryByText(`Requested model: ${calls.find((call) => call.id !== id)!.model}`)).toBeNull()
        await user.click(row)
        expect(openAgentToolFlow).toHaveBeenLastCalledWith({ toolCallId: id, toolName: 'Agent', title })
      }
    })

    it.each(['error', 'cancelled'] as const)('keeps the full requested model on a %s row', (status) => {
      mockMessageListActions.mockReturnValue({ openAgentToolFlow: vi.fn() })
      const model =
        'OpenRouter Claude Sonnet 4.5 with a very long caller supplied model name that must remain fully readable'
      render(
        <AgentExecutionTimeline
          view={createToolResponse({
            tool: { id: 'Agent', name: 'Agent', description: 'Run subagent', type: 'provider' },
            status,
            arguments: { description: 'Inspect renderer', model },
            response:
              status === 'error' ? { isError: true, content: [{ type: 'text', text: 'Unknown model' }] } : undefined
          })}
        />
      )
      const row = screen.getByRole('button', { name: /Inspect renderer/ })
      expect(within(row).getByText(`Requested model: ${model}`)).toBeVisible()
      expect(
        within(row).getByText(status === 'error' ? 'message.tools.status.failed' : 'message.tools.cancelled')
      ).toBeVisible()
    })

    it.each([
      { description: 'Inspect renderer' },
      { description: 'Inspect renderer', model: '' },
      { description: 'Inspect renderer', model: '   ' },
      { description: 'Inspect renderer', model: 42 },
      { description: 'Inspect renderer', model: null },
      { description: 'Inspect renderer', model: ['Claude Sonnet 4.5'] }
    ])('omits the requested model for invalid or missing model input: %j', (arguments_) => {
      mockMessageListActions.mockReturnValue({ openAgentToolFlow: vi.fn() })
      render(
        <AgentExecutionTimeline
          view={createToolResponse({
            tool: { id: 'Agent', name: 'Agent', description: 'Run subagent', type: 'provider' },
            status: 'done',
            arguments: arguments_
          })}
        />
      )
      expect(
        within(screen.getByRole('button', { name: /Inspect renderer/ })).queryByText(/Requested model:/)
      ).toBeNull()
    })

    it('opens the right-pane flow only from subagent rows', () => {
      const openAgentToolFlow = vi.fn()
      mockMessageListActions.mockReturnValue({ openAgentToolFlow })
      const toolResponse = createToolResponse({
        tool: { id: 'Agent', name: 'Agent', description: 'Run subagent', type: 'provider' },
        status: 'done',
        arguments: { description: 'Inspect renderer', prompt: 'Check the message renderer' },
        response: 'ok'
      })

      render(<AgentExecutionTimeline view={toolResponse} />)

      fireEvent.click(screen.getByRole('button', { name: /Inspect renderer/ }))
      expect(openAgentToolFlow).toHaveBeenCalledWith({
        toolCallId: 'call-123',
        toolName: 'Agent',
        title: 'Inspect renderer'
      })
    })

    it('keeps ordinary tool row clicks local even when the flow action exists', () => {
      const openAgentToolFlow = vi.fn()
      mockMessageListActions.mockReturnValue({ openAgentToolFlow })
      const toolResponse = createToolResponse({
        tool: { id: 'Bash', name: 'Bash', description: 'Execute command', type: 'provider' },
        status: 'done',
        arguments: { command: 'pwd' },
        response: 'ok'
      })

      render(<AgentExecutionTimeline view={toolResponse} />)

      const toolHeader = screen.getByRole('button', { name: /pwd/ })

      fireEvent.click(toolHeader)
      expect(openAgentToolFlow).not.toHaveBeenCalled()
      expect(screen.getByTestId('collapse-content-Bash')).toBeVisible()

      fireEvent.click(toolHeader)
      expect(screen.getByTestId('collapse-content-Bash')).not.toBeVisible()
    })
  })

  describe('Bash result presentation', () => {
    it('shows Bash output without a section label', async () => {
      const user = userEvent.setup()
      const toolResponse = createToolResponse({
        tool: { id: 'Bash', name: 'Bash', description: 'Execute command', type: 'provider' },
        status: 'done',
        arguments: { command: 'pwd' },
        response: '/workspace'
      })

      render(<AgentExecutionTimeline view={toolResponse} />)
      await user.click(screen.getByRole('button'))

      const content = screen.getByTestId('collapse-content-Bash')
      expect(content).not.toHaveTextContent('Output')
      await waitFor(() => expect(content).toHaveTextContent('/workspace'))
    })

    it('labels failed Bash execution details as an error instead of command output', async () => {
      const user = userEvent.setup()
      const errorText =
        'sandbox escalation to "danger-full-access" is not strictly wider than this call\'s current "danger-full-access" mode'
      const toolResponse = createToolResponse({
        tool: { id: 'Bash', name: 'Bash', description: 'Execute command', type: 'provider' },
        status: 'error',
        arguments: { command: 'pwd' },
        response: { isError: true, content: [{ type: 'text', text: errorText }] }
      })

      render(<AgentExecutionTimeline view={toolResponse} />)
      await user.click(screen.getByRole('button'))

      const content = screen.getByTestId('collapse-content-Bash')
      expect(screen.getAllByText('Error').length).toBeGreaterThan(0)
      await waitFor(() => expect(content).toHaveTextContent(errorText))
      expect(content).not.toHaveTextContent('Output')
    })
  })

  describe('Bash streaming', () => {
    it('expands the available Bash input before streaming output arrives', async () => {
      const toolResponse = createToolResponse({
        tool: { id: 'Bash', name: 'Bash', description: 'Execute command', type: 'provider' },
        status: 'streaming',
        partialArguments: '{"command": "npm install",'
      })

      render(<AgentExecutionTimeline view={toolResponse} />)

      const trigger = screen.getByRole('button', { name: /npm install/ })
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      await userEvent.setup().click(trigger)
      expect(within(screen.getByTestId('collapse-content-Bash')).getByText('npm install')).toBeVisible()
      expect(trigger).not.toHaveTextContent('npm install')
    })
  })

  describe('Canonical ACP subagent flow button', () => {
    it('renders clickable canonical subagent flow button with canonical title and model even when wire toolName is Tool', async () => {
      const openAgentToolFlow = vi.fn()
      mockMessageListActions.mockReturnValue({ openAgentToolFlow })
      const toolResponse = createToolResponse({
        tool: { id: 'kimi-sub-1', name: 'Tool', description: '', type: 'provider' },
        status: 'done',
        arguments: { prompt: 'Raw prompt line' },
        canonicalTool: {
          kind: 'subagent',
          rawName: 'Agent',
          title: 'Inspect module A',
          description: 'Inspect module A',
          prompt: 'Raw prompt line',
          model: 'kimi-code/k3',
          sessionId: 'kimi-session:agent-0'
        }
      })

      render(<AgentExecutionTimeline view={toolResponse} />)

      const button = screen.getByRole('button', { name: /Inspect module A/i })
      expect(button).toBeInTheDocument()
      expect(button).toHaveTextContent('kimi-code/k3')
      await userEvent.setup().click(button)
      expect(openAgentToolFlow).toHaveBeenCalledWith({
        toolCallId: 'call-123',
        taskId: 'kimi-session:agent-0',
        toolName: 'Tool',
        title: 'Inspect module A'
      })
    })

    it('renders plain text while subagent is working and stays clickable, static muted when cancelled', async () => {
      const openAgentToolFlow = vi.fn()
      mockMessageListActions.mockReturnValue({ openAgentToolFlow })
      const baseCanonical = {
        kind: 'subagent' as const,
        rawName: 'Agent',
        title: 'Inspect module B',
        description: 'Inspect module B',
        prompt: 'Inspect module B'
      }

      const { rerender } = render(
        <AgentExecutionTimeline
          view={createToolResponse({
            tool: { id: 'sub-run', name: 'Agent', description: '', type: 'provider' },
            status: 'invoking',
            canonicalTool: baseCanonical
          })}
        />
      )

      const workingBtn = screen.getByRole('button', { name: /Inspect module B/i })
      expect(workingBtn).not.toBeDisabled()
      const workingSpan = within(workingBtn).getByText('Inspect module B')
      expect(workingSpan.className).not.toContain('animation-shimmer')
      expect(workingSpan.className).toContain('text-muted-foreground')
      await userEvent.setup().click(workingBtn)
      expect(openAgentToolFlow).toHaveBeenCalledTimes(1)

      rerender(
        <AgentExecutionTimeline
          view={createToolResponse({
            tool: { id: 'sub-run', name: 'Agent', description: '', type: 'provider' },
            status: 'cancelled',
            canonicalTool: baseCanonical
          })}
        />
      )
      const stoppedBtn = screen.getByRole('button', { name: /Inspect module B/i })
      const stoppedSpan = within(stoppedBtn).getByText('Inspect module B')
      expect(stoppedSpan.className).not.toContain('animation-shimmer')
      expect(stoppedBtn.className).toContain('text-muted-foreground')

      rerender(
        <AgentExecutionTimeline
          view={createToolResponse({
            tool: { id: 'sub-run', name: 'Agent', description: '', type: 'provider' },
            status: 'done',
            canonicalTool: baseCanonical
          })}
        />
      )
      const doneBtn = screen.getByRole('button', { name: /Inspect module B/i })
      const doneSpan = within(doneBtn).getByText('Inspect module B')
      expect(doneSpan.className).not.toContain('animation-shimmer')
      expect(doneBtn.className).not.toContain('text-muted-foreground')
    })
  })

  describe('SubagentControlTool, Workflow custom dispatch, and GenericTool', () => {
    it('renders live subagent_control wait as a muted single line without disclosure box', () => {
      const waitLiveResponse = createToolResponse({
        tool: { id: 'wait', name: 'wait', description: '', type: 'provider' },
        status: 'invoking',
        canonicalTool: {
          kind: 'subagent_control',
          rawName: 'wait',
          action: 'wait',
          targetIds: ['child-1']
        }
      })

      render(<AgentExecutionTimeline view={waitLiveResponse} />)
      const waitLabel = screen.getByText('Wait for subagent')
      expect(waitLabel.className).not.toContain('animation-shimmer')
      expect(waitLabel.className).toContain('text-muted-foreground')
      expect(screen.queryByRole('textbox')).toBeNull()
      expect(screen.queryByRole('button')).toBeNull()
      expect(screen.queryByTestId('collapse-content-subagent_control:wait')).not.toBeInTheDocument()
    })
    it('renders subagent_control message card with inline jump button and no ack boilerplate', async () => {
      const openAgentToolFlow = vi.fn()
      mockMessageListActions.mockReturnValue({ openAgentToolFlow })
      const user = userEvent.setup()
      const toolResponse = createToolResponse({
        tool: { id: 'SendMessage', name: 'SendMessage', description: '', type: 'provider' },
        status: 'done',
        canonicalTool: {
          kind: 'subagent_control',
          rawName: 'SendMessage',
          action: 'message',
          targetIds: ['worker-1'],
          targetLabel: 'worker-1',
          model: 'claude-sonnet-4-6',
          message: 'Please double-check edge cases',
          output: { delivered: true }
        }
      })

      render(<AgentExecutionTimeline view={toolResponse} />)

      const jumpBtn = screen.getByRole('button', { name: 'Open subagent' })
      await user.click(jumpBtn)
      expect(openAgentToolFlow).toHaveBeenCalledWith({
        toolCallId: 'call-123',
        taskId: 'worker-1',
        toolName: 'SendMessage',
        title: 'worker-1'
      })

      const headerBtn = screen.getByRole('button', { name: /Message subagent/i })
      expect(headerBtn).toHaveTextContent('worker-1')
      expect(headerBtn).toHaveTextContent('claude-sonnet-4-6')
      await user.click(headerBtn)

      const content = screen.getByTestId('collapse-content-subagent_control:message')
      expect(content).toHaveTextContent('Please double-check edge cases')
      expect(content).not.toHaveTextContent('delivered')
      expect(screen.queryByText('Message')).not.toBeInTheDocument()
    })

    it('opens the linked spawn flow for a subagent control jump button', async () => {
      const openAgentToolFlow = vi.fn()
      mockMessageListActions.mockReturnValue({ openAgentToolFlow })
      const spawnPart = {
        type: 'dynamic-tool',
        toolCallId: 'spawn-1',
        toolName: 'Agent',
        state: 'output-available',
        input: { description: 'Inspect renderer' },
        output: { status: 'async_launched', agentId: 'worker-1' },
        callProviderMetadata: {
          cherry: {
            canonicalTool: { kind: 'subagent', rawName: 'Agent', description: 'Inspect renderer' }
          }
        }
      } as unknown as CherryMessagePart
      const startedEvent = {
        type: 'data-agent-task-event',
        data: {
          event: 'started',
          taskId: 'worker-1',
          toolUseId: 'spawn-1',
          status: 'in_progress',
          title: 'Inspect renderer'
        }
      } as unknown as CherryMessagePart
      const toolResponse = createToolResponse({
        tool: { id: 'SendMessage', name: 'SendMessage', description: '', type: 'provider' },
        status: 'done',
        canonicalTool: {
          kind: 'subagent_control',
          rawName: 'SendMessage',
          action: 'message',
          targetIds: ['worker-1'],
          targetLabel: 'worker-1',
          message: 'Continue work'
        }
      })
      const user = userEvent.setup()

      render(
        <SubagentStatusProvider messageIds={['m1', 'm2']} rows={{ m1: [spawnPart, startedEvent], m2: [] }}>
          <AgentExecutionTimeline view={toolResponse} />
        </SubagentStatusProvider>
      )

      await user.click(screen.getByRole('button', { name: 'Open subagent' }))
      expect(openAgentToolFlow).toHaveBeenCalledWith({
        toolCallId: 'spawn-1',
        taskId: 'worker-1',
        toolName: 'SendMessage',
        title: 'Inspect renderer'
      })
    })

    it('renders subagent_control wait flat status list and keeps successful stop single-line while expanding errors', async () => {
      const user = userEvent.setup()
      const waitResponse = createToolResponse({
        tool: { id: 'wait', name: 'wait', description: '', type: 'provider' },
        status: 'done',
        canonicalTool: {
          kind: 'subagent_control',
          rawName: 'wait',
          action: 'wait',
          targetIds: ['child-1', 'child-2'],
          output: {
            'child-1': { status: 'completed', message: 'All tests passed' },
            'child-2': { status: 'failed', message: 'Timed out' }
          }
        }
      })

      const { unmount } = render(<AgentExecutionTimeline view={waitResponse} />)
      const headerBtn = screen.getByRole('button', { name: /Wait for subagent/i })
      expect(headerBtn).toHaveTextContent('2 subagents')
      await user.click(headerBtn)

      const content = screen.getByTestId('collapse-content-subagent_control:wait')
      expect(content).not.toHaveTextContent('Subagent status')
      expect(content).toHaveTextContent('child-1')
      expect(content).toHaveTextContent('completed')
      expect(content).toHaveTextContent('All tests passed')
      expect(content).toHaveTextContent('child-2')
      expect(content).toHaveTextContent('failed')
      expect(content).toHaveTextContent('Timed out')
      unmount()

      const stopResponse = createToolResponse({
        tool: { id: 'stop_subagent', name: 'stop_subagent', description: '', type: 'provider' },
        status: 'done',
        canonicalTool: {
          kind: 'subagent_control',
          rawName: 'stop_subagent',
          action: 'stop',
          targetIds: ['child-1'],
          output: 'Stopped cleanly'
        }
      })
      const { unmount: unmountStop } = render(<AgentExecutionTimeline view={stopResponse} />)
      expect(screen.getByText('Stop subagent')).toBeInTheDocument()
      expect(screen.getByText('child-1')).toBeInTheDocument()
      expect(screen.queryByRole('button')).toBeNull()
      expect(screen.queryByTestId('collapse-content-subagent_control:stop')).not.toBeInTheDocument()
      expect(screen.queryByText('Stopped cleanly')).not.toBeInTheDocument()
      unmountStop()

      const failedStopResponse = createToolResponse({
        tool: { id: 'stop_subagent', name: 'stop_subagent', description: '', type: 'provider' },
        status: 'error',
        response: { isError: true, content: [{ type: 'text', text: 'Failed to stop child-1' }] },
        canonicalTool: {
          kind: 'subagent_control',
          rawName: 'stop_subagent',
          action: 'stop',
          targetIds: ['child-1'],
          status: 'failed'
        }
      })
      render(<AgentExecutionTimeline view={failedStopResponse} />)
      await user.click(screen.getByRole('button', { name: /Stop subagent/i }))
      expect(screen.getByTestId('collapse-content-subagent_control:stop')).toHaveTextContent('Failed to stop child-1')
    })

    it('renders claude:workflow through WorkflowTool', async () => {
      const user = userEvent.setup()
      const toolResponse = createToolResponse({
        tool: { id: 'Workflow', name: 'Workflow', description: '', type: 'provider' },
        status: 'done',
        canonicalTool: {
          kind: 'custom',
          customType: 'claude:workflow',
          payload: { name: 'audit-deps', script: 'console.log("ok")' },
          output: { workflowName: 'audit-deps', summary: 'Checked 12 packages' },
          fallback: {
            kind: 'generic',
            name: 'Workflow',
            title: 'audit-deps',
            category: 'subagent'
          }
        }
      })

      render(<AgentExecutionTimeline view={toolResponse} />)
      const btn = screen.getByRole('button', { name: /Workflow|Started workflow/i })
      await user.click(btn)
      const content = screen.getByTestId('collapse-content-Workflow')
      expect(content).toHaveTextContent('Checked 12 packages')
    })

    it('upgrades GenericTool with humanized header, preview, clean output, subagent_link alongside output, and empty guard', async () => {
      const user = userEvent.setup()
      const plainOutputTool = createToolResponse({
        tool: { id: 'list_dir', name: 'list_dir', description: '', type: 'provider' },
        status: 'done',
        canonicalTool: {
          kind: 'generic',
          name: 'list_dir',
          title: 'list_dir',
          category: 'search',
          locations: [{ path: '/repo/src/components' }],
          args: { DirectoryPath: '/repo/src/components', emptyStr: '' },
          blocks: [{ type: 'subagent_link', sessionId: 'child-1', title: 'Inspect child' }],
          output: { content: [{ type: 'text', text: 'Button.tsx\nCard.tsx' }] }
        }
      })

      const { unmount } = render(<AgentExecutionTimeline view={plainOutputTool} />)
      const header = screen.getByRole('button', { name: /List dir/i })
      expect(header).toHaveTextContent('List dir')
      expect(header).toHaveTextContent('components')
      await user.click(header)

      const content = screen.getByTestId('collapse-content-generic:list_dir')
      expect(content).toHaveTextContent('Button.tsx')
      expect(content).toHaveTextContent('Card.tsx')
      expect(content).toHaveTextContent('DirectoryPath')
      expect(content).not.toHaveTextContent('emptyStr')
      expect(content).not.toHaveTextContent('"output"')
      unmount()

      const singleLineStatusTool = createToolResponse({
        tool: { id: 'update_focus', name: 'update_focus', description: '', type: 'provider' },
        status: 'done',
        canonicalTool: {
          kind: 'generic',
          name: 'update_focus',
          title: 'update_focus',
          category: 'plan',
          args: { focus: 'Auditing adapters' },
          output: { ok: true }
        }
      })
      const { unmount: unmountStatus } = render(<AgentExecutionTimeline view={singleLineStatusTool} />)
      expect(screen.getByText('Update focus')).toBeInTheDocument()
      expect(screen.getByText('Auditing adapters')).toBeInTheDocument()
      expect(screen.queryByRole('button')).toBeNull()
      expect(screen.queryByTestId('collapse-content-generic:update_focus')).not.toBeInTheDocument()
      unmountStatus()

      const jsonOutputTool = createToolResponse({
        tool: { id: 'update_focus', name: 'update_focus', description: '', type: 'provider' },
        status: 'done',
        canonicalTool: {
          kind: 'generic',
          name: 'update_focus',
          title: 'update_focus',
          category: 'plan',
          output: { nested: { step: 2, ok: true } }
        }
      })
      const { unmount: unmountJson } = render(<AgentExecutionTimeline view={jsonOutputTool} />)
      await user.click(screen.getByRole('button', { name: /Update focus/i }))
      expect(screen.getByTestId('collapse-content-generic:update_focus')).toHaveTextContent('"step": 2')
      unmountJson()

      const emptyTool = createToolResponse({
        tool: { id: 'noop', name: 'noop_tool', description: '', type: 'provider' },
        status: 'done',
        canonicalTool: {
          kind: 'generic',
          name: 'noop_tool',
          title: 'noop_tool',
          category: 'other'
        }
      })
      render(<AgentExecutionTimeline view={emptyTool} />)
      expect(screen.getByText('Noop tool')).toBeInTheDocument()
      expect(screen.queryByRole('button', { expanded: false })).toBeNull()
      expect(screen.queryByTestId('collapse-content-generic:noop_tool')).not.toBeInTheDocument()
    })

    it('does not mount a code viewer for a completed Read', () => {
      const toolResponse = createToolResponse({
        tool: { id: 'read-1', name: 'Read', description: '', type: 'provider' },
        arguments: { file_path: '/src/example.ts' },
        status: 'done',
        response: '1→export const lazyMarker = true'
      })
      render(<AgentExecutionTimeline view={toolResponse} />)
      expect(screen.getByText('example.ts', { selector: ':not([data-testid="tooltip-content"])' })).toBeVisible()
      expect(screen.queryByTestId('code-viewer')).toBeNull()
      expect(screen.queryByRole('button')).toBeNull()
    })

    it('renders ToMarkdown from cherry:to_markdown and strips Cherry prefixes on displayName', () => {
      const markdownPart = {
        type: 'dynamic-tool',
        toolCallId: 'to-md-1',
        toolName: 'mcp__cherry_tools__to_markdown',
        state: 'output-available',
        input: { path: '/docs/spec.pdf' },
        output: 'ok',
        callProviderMetadata: {
          cherry: {
            canonicalTool: {
              kind: 'custom',
              customType: 'cherry:to_markdown',
              payload: { toolName: 'mcp__cherry_tools__to_markdown', input: { path: '/docs/spec.pdf' } },
              fallback: { kind: 'generic', name: 'to_markdown', title: '/docs/spec.pdf', category: 'file' }
            }
          }
        }
      } as unknown as CherryMessagePart

      render(<AgentExecutionTimeline view={projectToolCall(markdownPart)!} />)
      expect(screen.getByText('message.tools.labels.toMarkdown')).toBeInTheDocument()
      expect(screen.getByText('spec.pdf')).toBeInTheDocument()
    })
  })
})
