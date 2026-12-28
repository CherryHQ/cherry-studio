import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { beforeAll, expect, it, vi } from 'vitest'

import { CodeStyleProvider } from '@renderer/components/CodeStyleProvider'
import { dataApiService } from '@renderer/data/DataApiService'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import en from '@renderer/i18n/locales/en-us.json'
import { ipcApi } from '@renderer/ipc'
import type {
  WorkCardData,
  WorkProcess as ProcessData,
  WorkProcessQuery,
  WorkProcessRun
} from '@shared/data/api/schemas/personalAssistant'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { PersonalAssistantApproval } from '@shared/ipc/schemas/ai'

import { WorkProcess } from '../WorkProcess'

vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useDataApi')
vi.mock('@renderer/components/FilePreview', () => ({ useOptionalOpenFilePreviewTab: () => vi.fn() }))

const i18n = createInstance()
beforeAll(async () => {
  CSSStyleSheet.prototype.replaceSync ??= () => {}
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
})

const work: WorkCardData = {
  workRef: 'root',
  title: 'Summary',
  owner: 'Cherry Assistant',
  revision: 3,
  status: 'completed',
  createdAt: 1,
  artifacts: []
}
const run = (parts: CherryMessagePart[], id = 'reply'): WorkProcessRun => ({
  workRef: 'worker',
  revision: 1,
  status: 'completed',
  title: 'Collect evidence',
  topicId: 'scoped-run',
  messages: [{ id, role: 'assistant', parts }]
})

function openActivity(
  read: (query: WorkProcessQuery) => ProcessData | Promise<ProcessData>,
  options?: {
    pendingApprovals?: readonly PersonalAssistantApproval[]
    onRespondApproval?: (approvalId: string, approved: boolean) => Promise<boolean>
  }
) {
  MockDataApiUtils.resetMocks()
  vi.mocked(dataApiService.get).mockImplementation(async (path, options) => {
    if (path !== '/pa/works/root/process') throw Error('Unexpected request ' + path)
    return read(options?.query as WorkProcessQuery) as never
  })
  const { Wrapper } = createSWRTestWrapper()
  return render(
    <I18nextProvider i18n={i18n}>
      <Wrapper>
        <CodeStyleProvider>
          <WorkProcess
            work={work}
            workspaceId="workspace"
            pendingApprovals={options?.pendingApprovals}
            onRespondApproval={options?.onRespondApproval}
          />
        </CodeStyleProvider>
      </Wrapper>
    </I18nextProvider>
  )
}

it('shows completed work independently of delivery and exposes only recorded activity and file changes', async () => {
  const user = userEvent.setup()
  openActivity(() => ({
    delivered: false,
    runs: [
      run([
        { type: 'text', text: 'Private worker answer' },
        { type: 'reasoning', text: 'Private reasoning' },
        { type: 'data-agent-plan', data: { entries: [{ content: 'Check totals', status: 'completed' }] } },
        {
          type: 'data-agent-task-event',
          data: { event: 'notification', taskId: 'background', title: 'Compile appendix', status: 'error' }
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'question',
          toolName: 'AskUserQuestion',
          state: 'approval-requested',
          approval: { id: 'blocked' },
          input: { questions: [{ question: 'Resolve this here?' }] }
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'read',
          toolName: 'Read',
          state: 'output-available',
          input: { file_path: '/tmp/source.md', offset: 9 },
          output: 'ok'
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'edit',
          toolName: 'Edit',
          state: 'output-available',
          input: { file_path: '/tmp/report.md', old_string: 'alpha', new_string: 'beta' },
          output: 'ok'
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'job',
          toolName: 'export_report',
          state: 'output-available',
          input: {},
          output: { mcpTask: { detached: true, taskId: 'outside', status: 'input_required' } }
        }
      ])
    ]
  }))
  expect(await screen.findByText('Not delivered')).toBeVisible()
  expect(screen.getByText('Completed')).toBeVisible()
  expect(screen.getByText('Check totals')).toBeVisible()
  expect(screen.getByText('Compile appendix')).toBeVisible()
  expect(await screen.findByText('report.md')).toBeVisible()
  const source = await screen.findByText('source.md')
  expect(source).toBeVisible()
  expect(source).toHaveTextContent('source.md:9')
  const timelineSteps = Array.from(document.querySelectorAll<HTMLElement>('[data-timeline-step]'))
  expect(timelineSteps.length).toBeGreaterThanOrEqual(4)
  expect(timelineSteps[0].querySelector('[data-timeline-line="top"]')).toHaveClass('bg-transparent')
  expect(timelineSteps[0].querySelector('[data-timeline-line="bottom"]')).toHaveClass('bg-border')
  expect(timelineSteps[1].querySelector('[data-timeline-line="top"]')).toHaveClass('bg-border')
  expect(timelineSteps[1].querySelector('[data-timeline-line="bottom"]')).toHaveClass('bg-border')
  expect(timelineSteps.at(-1)?.querySelector('[data-timeline-line="top"]')).toHaveClass('bg-border')
  expect(timelineSteps.at(-1)?.querySelector('[data-timeline-line="bottom"]')).toHaveClass('bg-transparent')
  expect(screen.queryByRole('link', { name: /source\.md/ })).not.toBeInTheDocument()
  expect(screen.queryByText(/Private|Resolve this here/)).not.toBeInTheDocument()
  expect(vi.mocked(dataApiService.get).mock.calls.map(([path]) => path)).not.toContain('/mcp-tasks/outside')
  const changes = screen.getByRole('button', { name: /Turn 1 \(1 file\)/ })
  expect(changes).toHaveTextContent('+1')
  expect(changes).toHaveTextContent('−1')
  await user.click(changes)
  expect(within(await screen.findByRole('region', { name: /Turn 1/ })).getByText('/tmp/report.md')).toBeVisible()
})

function agent(id: string, description: string): CherryMessagePart {
  return {
    type: 'dynamic-tool',
    toolCallId: id,
    toolName: 'Agent',
    state: 'output-available',
    input: { description },
    output: { status: 'completed' }
  }
}
const shell = (command: string): CherryMessagePart => ({
  type: 'dynamic-tool',
  toolCallId: command,
  toolName: 'Bash',
  state: 'output-available',
  input: { command },
  output: 'ok'
})

it('follows nested tool calls under their originating worker and adds earlier child history without replacing the latest turn', async () => {
  const user = userEvent.setup()
  let advanced = false
  openActivity(({ workspaceId, expectedRevision, workerRef, childPath, before }) => {
    if (workspaceId !== 'workspace' || expectedRevision !== 3) throw Error('Wrong assignment')
    if (!childPath) return { delivered: true, runs: [run([agent('collect', 'Gather notes')])] }
    if (workerRef === 'worker' && childPath.join('/') === 'collect')
      return { delivered: true, runs: [run([agent('check', 'Verify sources')])] }
    if (workerRef !== 'worker' || childPath.join('/') !== 'collect/check') throw Error('Wrong worker')
    if (before === 'shifted') return { delivered: true, runs: [run([shell('cat notes')])], olderCursor: 'cursor' }
    if (advanced && !before)
      return { delivered: true, runs: [run([shell('tail notes')], 'latest')], olderCursor: 'shifted' }
    if (before === 'cursor') return { delivered: true, runs: [run([shell('ls notes')], 'earlier')] }
    return { delivered: true, runs: [run([shell('cat notes')])], olderCursor: 'cursor' }
  })
  await user.click(await screen.findByRole('button', { name: /Gather notes/ }))
  await user.click(await screen.findByRole('button', { name: /Verify sources/ }))
  expect(await screen.findByText('cat notes')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Show earlier activity' }))
  expect(await screen.findByText('ls notes')).toBeVisible()
  expect(screen.getByText('cat notes')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Show earlier activity' })).not.toBeInTheDocument()
  advanced = true
  act(() => MockDataApiUtils.emitDataChange([{ endpoint: '/pa/works/:id/process' }]))
  expect(await screen.findByText('tail notes')).toBeVisible()
  expect(screen.queryByText('ls notes')).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Show earlier activity' }))
  expect(await screen.findByText('cat notes')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Back' }))
  expect(await screen.findByRole('button', { name: /Verify sources/ })).toBeVisible()
  expect(screen.queryByText('cat notes')).not.toBeInTheDocument()
})

it('stops showing live activity when the run settles before the final plan or task event', async () => {
  let running = true
  const recorded = run([
    {
      type: 'data-agent-plan',
      data: { entries: [{ content: 'Check totals', activeForm: 'Checking totals', status: 'in_progress' }] }
    },
    {
      type: 'data-agent-task-event',
      data: {
        event: 'started',
        taskId: 'shell',
        title: 'Analyze sources',
        activeText: 'Analyzing sources',
        status: 'in_progress'
      }
    }
  ])
  openActivity(() => ({
    delivered: false,
    runs: [
      {
        ...recorded,
        status: running ? 'running' : 'completed',
        messages: recorded.messages.map((message) => ({
          ...message,
          metadata: { status: running ? 'pending' : 'success' }
        }))
      }
    ]
  }))
  expect(await screen.findByText('Checking totals')).toBeVisible()
  expect(screen.getByText('Analyzing sources')).toBeVisible()
  running = false
  act(() => MockDataApiUtils.emitDataChange([{ endpoint: '/pa/works/:id/process' }]))
  expect(await screen.findByText('Check totals')).toBeVisible()
  expect(screen.getByText('Analyze sources')).toBeVisible()
  expect(screen.queryByText(/Checking totals|Analyzing sources/)).not.toBeInTheDocument()
})

it('updates an expanded tool result even when the worker reuses its part and call IDs', async () => {
  const user = userEvent.setup()
  const ref = { topicId: 'scoped-run', messageId: 'reply', toolCallId: 'command', partId: 'part' }
  const read = vi
    .spyOn(ipcApi, 'request')
    .mockResolvedValue({ status: 'ready', purpose: 'text-range', text: 'In progress' })
  try {
    openActivity(() => ({
      delivered: false,
      runs: [
        run([
          {
            type: 'dynamic-tool',
            toolCallId: ref.toolCallId,
            toolName: 'Bash',
            state: 'output-available',
            input: { command: 'make report' },
            output: { $deferredToolResult: ref }
          }
        ])
      ]
    }))
    await user.click(await screen.findByRole('button', { name: /make report/ }))
    expect(await screen.findByText('In progress')).toBeVisible()
    read.mockResolvedValue({ status: 'ready', purpose: 'text-range', text: 'Report available' })
    act(() => MockDataApiUtils.emitDataChange([{ endpoint: '/pa/works/:id/process' }]))
    expect(await screen.findByText('Report available')).toBeVisible()
    expect(screen.queryByText('In progress')).not.toBeInTheDocument()
  } finally {
    read.mockRestore()
  }
})

it('hides cached work until access is rechecked when backing out of a still-loading child', async () => {
  const user = userEvent.setup()
  const child = Promise.withResolvers<ProcessData>()
  const reopened = Promise.withResolvers<ProcessData>()
  let recheck = false
  openActivity(({ childPath }) => {
    if (childPath) return child.promise
    return recheck ? reopened.promise : { delivered: true, runs: [run([agent('lookup', 'Inspect source')])] }
  })
  await user.click(await screen.findByRole('button', { name: /Inspect source/ }))
  recheck = true
  await user.click(screen.getByRole('button', { name: 'Back' }))
  expect(screen.queryByRole('button', { name: /Inspect source/ })).not.toBeInTheDocument()
  await act(async () => {
    child.resolve({ delivered: true, runs: [run([shell('child result')])] })
    reopened.resolve({ delivered: false, runs: [] })
  })
  expect(await screen.findByText('No activity yet.')).toBeVisible()
  expect(screen.queryByText('child result')).not.toBeInTheDocument()
})

it('keeps inline tail approvals actionable while process activity is loading and collapses write content by default', async () => {
  const user = userEvent.setup()
  const loading = Promise.withResolvers<ProcessData>()
  const onRespondApproval = vi.fn().mockResolvedValue(true)
  const approval: PersonalAssistantApproval = {
    approvalId: 'write-step',
    createdAt: 100,
    source: { workRef: 'root', workTitle: 'Summary', agentName: 'Writer' },
    preview: {
      kind: 'tool',
      toolName: 'write',
      input: { path: '/Users/demo/Desktop/summary.md', content: 'Draft summary content' },
      canonicalTool: { kind: 'write', filePath: '/Users/demo/Desktop/summary.md', content: 'Draft summary content' }
    }
  }
  openActivity(() => loading.promise, { pendingApprovals: [approval], onRespondApproval })
  expect(screen.getByText(en['common.loading'])).toBeVisible()
  const region = screen.getByRole('region', { name: en['personal_assistant.approval.title'] })
  expect(within(region).getByText('summary.md')).toBeVisible()
  expect(within(region).getByText('~/Desktop')).toBeVisible()
  expect(within(region).queryByText('Draft summary content')).not.toBeInTheDocument()
  await user.click(within(region).getByRole('button', { name: en['personal_assistant.approval.view_content'] }))
  expect(within(region).getByText('Draft summary content')).toBeVisible()
  await user.click(within(region).getByRole('button', { name: en['personal_assistant.approval.accept'] }))
  expect(onRespondApproval).toHaveBeenCalledWith('write-step', true)
})

it('hides an in-flight blocked tool step that duplicates an active inline tail approval', async () => {
  const approval: PersonalAssistantApproval = {
    approvalId: 'write-step',
    createdAt: 100,
    source: { workRef: 'root', workTitle: 'Summary', agentName: 'Writer' },
    preview: {
      kind: 'tool',
      toolName: 'write',
      input: { path: '/tmp/summary.md', content: 'Draft' },
      canonicalTool: { kind: 'write', filePath: '/tmp/summary.md', content: 'Draft' }
    }
  }
  openActivity(
    () => ({
      delivered: false,
      runs: [
        {
          ...run([
            {
              type: 'dynamic-tool',
              toolCallId: 'call-write-1',
              toolName: 'Write',
              state: 'input-available',
              input: { file_path: '/tmp/summary.md', content: 'Draft' }
            }
          ]),
          status: 'blocked'
        }
      ]
    }),
    { pendingApprovals: [approval], onRespondApproval: vi.fn().mockResolvedValue(true) }
  )
  expect(await screen.findByText('Not delivered')).toBeVisible()
  expect(screen.getAllByText('summary.md')).toHaveLength(1)
})
