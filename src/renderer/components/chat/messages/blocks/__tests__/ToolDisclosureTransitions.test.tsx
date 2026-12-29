import { projectionIpc } from '@test-mocks/renderer/ProjectionIpc'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import i18n from 'i18next'
import { afterEach, expect, it, vi } from 'vitest'

import { ProjectionReaderProvider } from '@renderer/hooks/agent/ProjectionReaderProvider'
import { ipcApi } from '@renderer/ipc'
import { MessageProjectionService } from '@renderer/services/aiTransport/MessageProjectionService'
import { invalidateCachedMessageUiStates, updateCachedMessageUiState } from '@renderer/services/messageUiStateCache'
import { WEB_SEARCH_TOOL_NAME } from '@shared/ai/builtinTools'
import type { CherryMessagePart } from '@shared/data/types/message'

import { MessageListProvider } from '../../MessageListProvider'
import { defaultMessageRenderConfig, type MessageListItem, type MessageListProviderValue } from '../../types'
import { BackgroundShellContext } from '../BackgroundShellContext'
import { MessagePartsScopeProvider } from '../MessagePartsContext'
import MessagePartsRenderer from '../MessagePartsRenderer'
import { clearShellCommandProgramCache, seedShellCommandProgramCache } from '../shellCommandProgram'

vi.mock('@data/hooks/usePreference', () => ({ usePreference: () => [false, vi.fn()] }))
const id = 'transition'
afterEach(() => {
  invalidateCachedMessageUiStates([id, 'previous'])
  clearShellCommandProgramCache()
})

function tree(
  parts: CherryMessagePart[],
  {
    background = false,
    beforeSteer = false,
    earlier = false,
    offscreen = false,
    live = true,
    expandLiveToolSteps = true,
    keepIntermediateAssistantText = true,
    thoughtAutoCollapse = defaultMessageRenderConfig.thoughtAutoCollapse
  } = {}
) {
  const message = {
    id,
    topicId: 'topic',
    role: 'assistant',
    status: live ? 'pending' : 'success',
    createdAt: new Date().toISOString(),
    isBeforeLatestRunInput: beforeSteer,
    partIds: parts.map((_, i) => 'p' + i)
  } as MessageListItem
  const messages = earlier
    ? [{ ...message, id: 'previous', status: 'success' as const, partIds: ['other'] }, message]
    : [message]
  const partsByMessageId: Record<string, CherryMessagePart[]> = {
    [id]: parts,
    previous: [{ ...shell, toolCallId: 'other', input: { command: 'pnpm lint' } } as CherryMessagePart]
  }
  const value: MessageListProviderValue = {
    state: {
      topic: { id: 'topic', name: 'Topic' } as MessageListProviderValue['state']['topic'],
      messages,
      partsByMessageId,
      messageNavigation: 'none',
      estimateSize: 400,
      overscan: 0,
      loadOlderDelayMs: 0,
      loadingResetDelayMs: 0,
      renderConfig: {
        ...defaultMessageRenderConfig,
        expandLiveToolSteps,
        thoughtAutoCollapse,
        keepIntermediateAssistantText
      },
      getMessageActivityState: (row) => ({
        isProcessing: row.status === 'pending',
        isStreamTarget: row.status === 'pending',
        isStreamLive: row.status === 'pending',
        isActiveTurnProcessing: row.status === 'pending',
        isApprovalAnchor: false
      })
    },
    actions: { navigateToRoute: vi.fn() },
    meta: { selectionLayer: false }
  }
  return (
    <MessageListProvider value={value}>
      <BackgroundShellContext value={new Set([...(earlier ? ['other'] : []), ...(background ? ['shell'] : [])])}>
        {messages.slice(offscreen ? 1 : 0).map((row) => (
          <MessagePartsScopeProvider key={row.id} messageId={row.id} parts={partsByMessageId[row.id]}>
            <MessagePartsRenderer message={row} />
          </MessagePartsScopeProvider>
        ))}
      </BackgroundShellContext>
    </MessageListProvider>
  )
}
async function project(parts: CherryMessagePart[]) {
  const ipc = projectionIpc()
  const store = new MessageProjectionService()
  const target = { kind: 'topic', topicId: 'topic' } as const
  const stop = store.subscribe(target, () => {})
  const row = { id, role: 'assistant' as const, partIds: parts.map((_, i) => 'p' + i), parts }
  await act(async () => ipc.attachments[0].resolve({ ...target, revision: 0, executions: [], messages: [row] }))
  return { reader: store.partsFor(target), stop }
}
const shell = {
  type: 'tool-Bash',
  toolCallId: 'shell',
  state: 'output-available',
  preliminary: true,
  input: { command: 'pnpm test', intent: 'Run the suite' },
  output: 'first line'
} as CherryMessagePart
const read = {
  type: 'tool-Read',
  toolCallId: 'read',
  state: 'output-available',
  input: { file_path: 'test.ts' },
  output: 'data'
} as CherryMessagePart

it('folds consecutive reads in projected history with filename preview and expands them without printing intent', async () => {
  const parts = [
    read,
    { ...read, toolCallId: 'other', input: { file_path: 'other.ts', intent: 'Compare versions' } }
  ] as CherryMessagePart[]
  const { reader, stop } = await project(parts)
  try {
    render(<ProjectionReaderProvider reader={reader}>{tree(parts, { live: false })}</ProjectionReaderProvider>)
    fireEvent.click(screen.getByTestId('completed-process-trigger'))
    const subfold = screen.getByTestId('tool-subfold-trigger')
    expect(subfold).toHaveAttribute('aria-expanded', 'false')
    expect(subfold).toHaveTextContent(i18n.t('message.tools.digest.readFiles', { count: 2 }))
    expect(subfold).toHaveTextContent('test.ts, other.ts')
    expect(screen.queryByText('Compare versions')).toBeNull()

    fireEvent.click(subfold)
    expect(await screen.findByText('test.ts', { selector: 'span' })).toBeVisible()
    expect(await screen.findByText('other.ts', { selector: 'span' })).toBeVisible()
    expect(screen.queryByText('Compare versions')).toBeNull()
  } finally {
    stop()
  }
})

it('keeps a promoted background command in its original place inside the live group', async () => {
  const parts = [shell, read]
  const { reader, stop } = await project(parts)
  try {
    render(
      <ProjectionReaderProvider reader={reader}>
        {tree(parts, { background: true, expandLiveToolSteps: false })}
      </ProjectionReaderProvider>
    )
    const header = screen.getByTestId('live-tool-group-header')
    expect(header).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('pnpm test')).toBeNull()
    fireEvent.click(header)
    expect(header).toHaveAttribute('aria-expanded', 'true')
    expect(await screen.findByText('pnpm test')).toBeVisible()
    expect(screen.getByText(i18n.t('message.tools.agent_background'))).toBeVisible()
    expect(screen.queryByText('first line')).toBeNull()
    expect(screen.queryByText('Run the suite')).toBeNull()
  } finally {
    stop()
  }
})

it('counts a background command as settled for the completed group header', () => {
  const runningShell = { ...shell, state: 'input-available', output: undefined } as CherryMessagePart
  render(tree([runningShell, read], { background: true, live: false }))
  const trigger = screen.getByTestId('completed-process-trigger')
  expect(trigger).toHaveTextContent(i18n.t('message.tools.processed'))
  expect(trigger).not.toHaveTextContent(i18n.t('local_agents.tool_result_unknown'))
})

it('keeps a completed background command row at its task status after the active snapshot clears', async () => {
  const runningShell = { ...shell, state: 'input-available', output: undefined } as CherryMessagePart
  const taskEvent = {
    type: 'data-agent-task-event',
    id: 'task-shell',
    data: {
      event: 'notification',
      taskId: 'shell-task',
      toolUseId: 'shell',
      taskType: 'local_bash',
      status: 'completed'
    }
  } as CherryMessagePart
  const parts = [runningShell, taskEvent]
  render(tree(parts, { live: false }))
  const trigger = screen.getByTestId('completed-process-trigger')
  expect(trigger).toHaveTextContent(i18n.t('message.tools.processed'))
  fireEvent.click(trigger)
  expect(await screen.findByTestId('tool-command-preview')).toHaveTextContent('pnpm test')
  expect(screen.queryByTestId('tool-call-aborted-row')).toBeNull()
})

it('keeps the terminal reading position and displayed output when a running command detaches', async () => {
  const output = Array.from({ length: 60 }, (_, index) => 'download test ' + index).join('\n')
  const parts = [{ ...shell, output } as CherryMessagePart, read]
  const { rerender } = render(tree(parts))
  const row = () => screen.getByText('pnpm test').closest<HTMLElement>('[data-block-id]')!
  const trigger = () =>
    within(row()).getByRole('button', { name: (name) => name.includes(i18n.t('message.tools.activity.projectChecks')) })
  await screen.findByText('pnpm test')
  fireEvent.click(trigger())
  expect(trigger()).toHaveAttribute('aria-expanded', 'true')
  const viewport = () => row().querySelector<HTMLElement>('[data-stream-text] [data-slot="scroll-area-viewport"]')!
  // Give both terminal mounts the same scroll range in jsdom.
  using height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
  height.mockReturnValue(240)
  await waitFor(() => {
    expect(viewport()?.textContent?.length).toBeGreaterThan(120)
    expect(viewport().scrollTop).toBe(240)
  })
  const visible = viewport().textContent
  fireEvent.scroll(viewport(), { target: { scrollTop: 42 } })
  rerender(tree(parts, { background: true }))
  await screen.findByText('pnpm test')
  expect(trigger()).toHaveAttribute('aria-expanded', 'true')
  expect(screen.queryByText('Run the suite')).toBeNull()
  expect(viewport().textContent.startsWith(visible)).toBe(true)
  expect(viewport().scrollTop).toBe(42)
  rerender(tree(parts, { background: true, earlier: true, live: false }))
  const displayed = viewport().textContent
  rerender(tree(parts, { background: true, live: false }))
  expect(viewport().textContent.startsWith(displayed)).toBe(true)
  expect(viewport().scrollTop).toBe(42)
})

it('keeps foreground motion on the live group while a background command stays static', async () => {
  const { rerender, container } = render(tree([shell, read], { background: true }))
  await screen.findByText('pnpm test')
  const animated = () => container.querySelectorAll<HTMLElement>('.animation-shimmer')
  expect(animated()).toHaveLength(1)
  expect(screen.getByTestId('process-header')).toContainElement(animated()[0])
  const shellRow = screen.getByText('pnpm test').closest<HTMLElement>('[data-block-id]')!
  expect(shellRow.querySelector('.animation-shimmer')).toBeNull()
  rerender(tree([shell, read], { background: true, live: false }))
  expect(animated()).toHaveLength(0)
})

it('keeps the other search result open and focused when a preceding search fails', async () => {
  const a = {
    type: `tool-${WEB_SEARCH_TOOL_NAME}`,
    toolCallId: 'a',
    state: 'input-available',
    input: { query: 'first query' }
  } as CherryMessagePart
  const b = {
    ...a,
    toolCallId: 'b',
    state: 'output-available',
    input: { query: 'second query' },
    output: [{ id: 1, title: 'Source B', url: 'https://example.com', content: 'details' }]
  } as CherryMessagePart
  const c = { ...b, toolCallId: 'c', input: { query: 'third query' } } as CherryMessagePart
  const { rerender } = render(tree([a, b, c]))
  fireEvent.click(screen.getByTestId('tool-subfold-trigger'))
  const trigger = () => screen.getByText('second query').closest('button')!
  await screen.findByText('second query')
  trigger().focus()
  fireEvent.click(trigger())
  expect(await screen.findByText('Source B')).toBeVisible()
  rerender(tree([a, b, c, shell]))
  expect(screen.getByText('Source B')).toBeVisible()
  rerender(tree([{ ...a, state: 'output-error', errorText: 'failed' } as CherryMessagePart, b, c, shell]))
  await waitFor(() => expect(trigger()).toHaveAttribute('aria-expanded', 'true'))
  expect(trigger()).toHaveFocus()
  expect(screen.getByText('Source B')).toBeVisible()
})

it('settles a retried lookup in a projected section before a steer', async () => {
  const failed = {
    ...read,
    toolCallId: 'fail',
    state: 'output-error',
    errorText: 'timeout',
    output: undefined
  } as CherryMessagePart
  const parts = [failed, read]
  const { reader, stop } = await project(parts)
  try {
    render(<ProjectionReaderProvider reader={reader}>{tree(parts, { beforeSteer: true })}</ProjectionReaderProvider>)
    const header = screen.getByTestId('completed-process-trigger')
    expect(header).toHaveAttribute('aria-expanded', 'false')
    expect(header).toHaveTextContent(i18n.t('message.tools.processed'))
  } finally {
    stop()
  }
})

it('collapses a pre-steer settled addressed section with an unretried failure while keeping its count', async () => {
  const failed = {
    ...read,
    toolCallId: 'fail-unretried',
    state: 'output-error',
    errorText: 'timeout',
    output: undefined
  } as CherryMessagePart
  const parts = [failed]
  const { reader, stop } = await project(parts)
  try {
    render(<ProjectionReaderProvider reader={reader}>{tree(parts, { beforeSteer: true })}</ProjectionReaderProvider>)
    const header = screen.getByTestId('completed-process-trigger')
    expect(header).toHaveAttribute('aria-expanded', 'false')
    expect(header).toHaveTextContent(i18n.t('message.tools.digest.failedCount', { count: 1 }))
  } finally {
    stop()
  }
})

it('keeps an addressed session tool inside the fold until its group opens', async () => {
  const parts = [
    {
      type: 'dynamic-tool',
      toolCallId: 'create',
      toolName: 'session_create',
      state: 'output-available',
      input: { title: 'Research' },
      output: {
        content: JSON.stringify({ ok: true, sessionId: 'session-research' }),
        metadata: { type: 'mcp', serverId: 'cherry-tools', serverName: 'cherry-tools' }
      }
    }
  ] as CherryMessagePart[]
  const { reader, stop } = await project(parts)
  try {
    render(<ProjectionReaderProvider reader={reader}>{tree(parts, { beforeSteer: true })}</ProjectionReaderProvider>)
    const header = screen.getByTestId('completed-process-trigger')
    expect(header).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Research')).toBeNull()
    fireEvent.click(header)
    expect(await screen.findByText('Research')).toBeVisible()
  } finally {
    stop()
  }
})

it('shows only the latest single-line row when live groups start collapsed and auto-locks open on detail click', async () => {
  const runningShell = {
    ...shell,
    output: 'first line\nsecond line\nstreaming tail'
  } as CherryMessagePart
  const followUpRead = { ...read, toolCallId: 'read-2', input: { file_path: 'next.ts' } } as CherryMessagePart
  const { rerender } = render(tree([read, runningShell], { expandLiveToolSteps: false, live: true }))

  const header = screen.getByTestId('live-tool-group-header')
  expect(header).toHaveAttribute('aria-expanded', 'false')
  expect(header).not.toHaveTextContent(i18n.t('message.tools.labels.bash'))

  const latestRow = screen.getByTestId('live-process-latest-row')
  expect(within(latestRow).getByText('pnpm test')).toBeVisible()
  expect(within(latestRow).queryByText('test.ts')).toBeNull()
  expect(within(latestRow).queryByText(/streaming tail/)).toBeNull()

  fireEvent.click(within(latestRow).getByRole('button'))
  expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'true')
  expect(screen.queryByTestId('live-process-latest-row')).toBeNull()
  expect(await screen.findByText('test.ts', { selector: 'span' })).toBeVisible()
  expect(screen.getByTestId('collapse-content-Bash')).toBeVisible()

  rerender(tree([read, runningShell, followUpRead], { expandLiveToolSteps: false, live: true }))
  expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'true')
  expect(await screen.findByText('next.ts', { selector: 'span' })).toBeVisible()

  rerender(
    tree([read, { ...runningShell, preliminary: false } as CherryMessagePart, followUpRead], {
      expandLiveToolSteps: false,
      live: false
    })
  )
  expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByTestId('collapse-content-Bash')).toBeVisible()
})

it('keeps a latest ThinkingBlock single-line in collapsed live preview and locks open on click even when thoughtAutoCollapse is false', async () => {
  const reasoning = {
    type: 'reasoning',
    text: 'Inspecting the failing test output in detail.',
    state: 'streaming'
  } as CherryMessagePart
  render(tree([read, reasoning], { expandLiveToolSteps: false, thoughtAutoCollapse: false, live: true }))

  expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'false')
  const latestRow = screen.getByTestId('live-process-latest-row')
  const thoughtTrigger = within(latestRow).getByRole('button')
  expect(thoughtTrigger).toHaveAttribute('aria-expanded', 'false')

  fireEvent.click(thoughtTrigger)
  expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'true')
  expect(screen.queryByTestId('live-process-latest-row')).toBeNull()
  expect(await screen.findByText('test.ts', { selector: 'span' })).toBeVisible()
})

it('does not lock an outer mixed process group open when thoughtAutoCollapse toggles while live steps are expanded', () => {
  const reasoning = {
    type: 'reasoning',
    text: 'Checking config before reading.',
    state: 'done'
  } as CherryMessagePart
  const { rerender } = render(
    tree([reasoning, read], { expandLiveToolSteps: true, thoughtAutoCollapse: true, live: true })
  )
  expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'true')

  rerender(tree([reasoning, read], { expandLiveToolSteps: true, thoughtAutoCollapse: false, live: true }))
  rerender(tree([reasoning, read], { expandLiveToolSteps: true, thoughtAutoCollapse: false, live: false }))
  expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
})

it('folds each commentary-delimited tool stretch inside the single settled Processed group while leaving edits flat', async () => {
  seedShellCommandProgramCache([
    { command: 'git status', result: { program: 'git', detail: 'status' } },
    { command: 'cd /repo && git diff', result: { program: 'git', detail: 'diff' } }
  ])
  const parts = [
    { type: 'text', text: 'Checking files and git history.', providerMetadata: { cherry: { phase: 'commentary' } } },
    { ...read, toolCallId: 'r1', input: { file_path: 'src/a.ts' } },
    { ...read, toolCallId: 'r2', input: { file_path: 'src/b.ts' } },
    { ...shell, toolCallId: 'g1', preliminary: false, input: { command: 'git status' }, output: 'clean' },
    { ...shell, toolCallId: 'g2', preliminary: false, input: { command: 'cd /repo && git diff' }, output: '' },
    { type: 'text', text: 'Applying the edit now.', providerMetadata: { cherry: { phase: 'commentary' } } },
    {
      type: 'tool-Edit',
      toolCallId: 'e1',
      state: 'output-available',
      input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' },
      output: 'ok'
    },
    { type: 'text', text: 'All done.', providerMetadata: { cherry: { phase: 'final_answer' } } }
  ] as CherryMessagePart[]

  render(tree(parts, { live: false, keepIntermediateAssistantText: false }))
  expect(screen.getByText('All done.')).toBeVisible()
  expect(screen.getAllByTestId('completed-process-trigger')).toHaveLength(1)
  fireEvent.click(screen.getByTestId('completed-process-trigger'))

  expect(await screen.findByText('Checking files and git history.')).toBeVisible()
  expect(screen.getByText('Applying the edit now.')).toBeVisible()

  const stretch = screen.getByTestId('tool-stretch-trigger')
  expect(stretch).toHaveAttribute('aria-expanded', 'false')
  expect(stretch).toHaveTextContent(i18n.t('message.tools.digest.readFiles', { count: 2 }))
  expect(stretch).toHaveTextContent(i18n.t('message.tools.digest.shellProgramCommands', { program: 'git', count: 2 }))
  expect(stretch).toHaveTextContent('a.ts, b.ts')
  expect(stretch).toHaveTextContent('status, diff')
  expect(screen.queryByTestId('tool-subfold-trigger')).toBeNull()
  // The single Edit stretch stays flat and directly visible inside the group.
  expect(screen.getByText('a.ts', { selector: 'span' })).toBeVisible()

  fireEvent.click(stretch)
  const content = await screen.findByTestId('tool-stretch-content')
  expect(stretch).toHaveAttribute('aria-expanded', 'true')
  expect(content.querySelectorAll('[data-block-id]')).toHaveLength(4)
})

it('folds a mixed tool stretch between commentary paragraphs into one row inside the single Processed group', async () => {
  seedShellCommandProgramCache([{ command: 'git status', result: { program: 'git', detail: 'status' } }])
  const parts = [
    { type: 'text', text: 'First update.', providerMetadata: { cherry: { phase: 'commentary' } } },
    { ...read, toolCallId: 'r1', input: { file_path: 'src/a.ts' } },
    { ...shell, toolCallId: 'g1', preliminary: false, input: { command: 'git status' }, output: 'clean' },
    { type: 'text', text: 'Second update.', providerMetadata: { cherry: { phase: 'commentary' } } },
    { type: 'text', text: 'Final answer.', providerMetadata: { cherry: { phase: 'final_answer' } } }
  ] as CherryMessagePart[]

  render(tree(parts, { live: false, keepIntermediateAssistantText: false }))
  fireEvent.click(screen.getByTestId('completed-process-trigger'))

  expect(screen.getAllByTestId('completed-process-trigger')).toHaveLength(1)
  expect(screen.getByText('First update.')).toBeVisible()
  expect(screen.getByText('Second update.')).toBeVisible()

  const stretch = screen.getByTestId('tool-stretch-trigger')
  expect(stretch).toHaveAttribute('aria-expanded', 'false')
  expect(stretch).toHaveTextContent(i18n.t('message.tools.groupHeader', { count: 2 }))

  fireEvent.click(stretch)
  const content = await screen.findByTestId('tool-stretch-content')
  expect(content.querySelectorAll('[data-block-id]')).toHaveLength(2)
})

it('keeps ineligible edits standalone while folding adjacent eligible tools in a commentary stretch', async () => {
  const parts = [
    { type: 'text', text: 'Reviewing changes.', providerMetadata: { cherry: { phase: 'commentary' } } },
    { ...read, toolCallId: 'r1', input: { file_path: 'src/a.ts' } },
    { ...read, toolCallId: 'r2', input: { file_path: 'src/b.ts' } },
    {
      type: 'tool-Edit',
      toolCallId: 'e1',
      state: 'output-available',
      input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' },
      output: 'ok'
    },
    { type: 'text', text: 'Applying done.', providerMetadata: { cherry: { phase: 'commentary' } } },
    { type: 'text', text: 'Done.', providerMetadata: { cherry: { phase: 'final_answer' } } }
  ] as CherryMessagePart[]

  render(tree(parts, { live: false, keepIntermediateAssistantText: false }))
  fireEvent.click(screen.getByTestId('completed-process-trigger'))

  const stretch = screen.getByTestId('tool-stretch-trigger')
  expect(stretch).toHaveTextContent(i18n.t('message.tools.digest.readFiles', { count: 2 }))
  expect(screen.queryAllByTestId('tool-stretch-trigger')).toHaveLength(1)
  expect(screen.getByText('a.ts', { selector: 'span' })).toBeVisible()
})

it('keeps an explicitly opened tool detail visible when a commentary stretch settles', () => {
  seedShellCommandProgramCache([{ command: 'git status', result: { program: 'git', detail: 'status' } }])
  const parts = [
    { type: 'text', text: 'Checking status.', providerMetadata: { cherry: { phase: 'commentary' } } },
    { ...read, toolCallId: 'r1', input: { file_path: 'src/a.ts' } },
    { ...shell, toolCallId: 'g1', preliminary: false, input: { command: 'git status' }, output: 'clean' },
    { type: 'text', text: 'All done.', providerMetadata: { cherry: { phase: 'final_answer' } } }
  ] as CherryMessagePart[]

  updateCachedMessageUiState(id, (current) => ({
    ...current,
    disclosures: { ...current.disclosures, 'live-scope\0agent-tool:g1': true }
  }))

  render(tree(parts, { live: false, keepIntermediateAssistantText: false }))
  expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')
  const stretch = screen.getByTestId('tool-stretch-trigger')
  expect(stretch).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByTestId('tool-stretch-content')).toBeVisible()
})

it('defers addressed shell IPC while live group is collapsed and folds adjacent same-program Bash on expand', async () => {
  const parts = [
    { ...shell, toolCallId: 'g1', preliminary: false, input: { command: 'git status' }, output: 'clean' },
    { ...shell, toolCallId: 'g2', preliminary: false, input: { command: 'cd /repo && git diff' }, output: '' }
  ] as CherryMessagePart[]
  const { reader, stop } = await project(parts)
  const spy = vi.spyOn(ipcApi, 'request').mockResolvedValueOnce([
    { program: 'git', detail: 'status' },
    { program: 'git', detail: 'diff' }
  ] as never)
  try {
    render(
      <ProjectionReaderProvider reader={reader}>
        {tree(parts, { live: true, expandLiveToolSteps: false })}
      </ProjectionReaderProvider>
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(spy).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('live-tool-group-header'))
    await waitFor(() => {
      const subfold = screen.getByTestId('tool-subfold-trigger')
      expect(subfold).toHaveTextContent(
        i18n.t('message.tools.digest.shellProgramCommands', { program: 'git', count: 2 })
      )
      expect(subfold).toHaveTextContent('status, diff')
    })
    expect(spy).toHaveBeenCalledTimes(1)
  } finally {
    spy.mockRestore()
    stop()
  }
})

it('renders consecutive successful generate_image results directly inline without collapsing into a sub-fold', async () => {
  const mcpMeta = {
    cherry: {
      transport: 'pi-durable',
      tool: { type: 'mcp', serverId: 'image-generation', serverName: 'image-generation', name: 'generate_image' }
    }
  }
  const parts = [
    {
      type: 'dynamic-tool',
      toolCallId: 'codemode-1',
      toolName: 'codemode',
      state: 'output-available',
      input: { code: 'await generate_image(...); await generate_image(...)' },
      output: 'ok'
    },
    {
      type: 'dynamic-tool',
      toolCallId: 'img-1',
      toolName: 'mcp__image_generation__generate_image',
      state: 'output-available',
      input: { prompt: 'A vibrant red square poster' },
      output: [{ id: 'file-1', name: 'first.png' }],
      callProviderMetadata: mcpMeta
    },
    {
      type: 'dynamic-tool',
      toolCallId: 'img-2',
      toolName: 'mcp__image_generation__generate_image',
      state: 'output-available',
      input: { prompt: 'A vibrant blue circle poster' },
      output: [{ id: 'file-2', name: 'second.png' }],
      callProviderMetadata: mcpMeta
    },
    { type: 'text', text: 'Done.' }
  ] as CherryMessagePart[]

  const spy = vi.spyOn(ipcApi, 'request').mockImplementation(async (channel, payload) => {
    if (channel === 'file.get_physical_path') {
      const { id: fileId } = payload as { id: string }
      return fileId === 'file-1' ? '/tmp/first.png' : '/tmp/second.png'
    }
    return undefined
  })

  try {
    const { container } = render(tree(parts, { live: false }))

    expect(screen.queryByTestId('tool-subfold-trigger')).toBeNull()
    expect(screen.getAllByText(i18n.t('chat.input.tools.generate_image.title'))).toHaveLength(2)
    await waitFor(() => expect(container.querySelectorAll('img')).toHaveLength(2))
    expect(screen.queryByText(i18n.t('chat.input.tools.generate_image.failed'))).toBeNull()
  } finally {
    spy.mockRestore()
  }
})

it('keeps consecutive failed generate_image results inside the process group with failure copy', () => {
  const mcpMeta = {
    cherry: {
      transport: 'pi-durable',
      tool: { type: 'mcp', serverId: 'image-generation', serverName: 'image-generation', name: 'generate_image' }
    }
  }
  const parts = [
    {
      type: 'dynamic-tool',
      toolCallId: 'codemode-1',
      toolName: 'codemode',
      state: 'output-available',
      input: { code: 'await generate_image(...); await generate_image(...)' },
      output: 'ok'
    },
    {
      type: 'dynamic-tool',
      toolCallId: 'img-1',
      toolName: 'mcp__image_generation__generate_image',
      state: 'output-available',
      input: { prompt: 'A vibrant red square poster' },
      output: 'No painting model is configured.',
      callProviderMetadata: mcpMeta
    },
    {
      type: 'dynamic-tool',
      toolCallId: 'img-2',
      toolName: 'mcp__image_generation__generate_image',
      state: 'output-available',
      input: { prompt: 'A vibrant blue circle poster' },
      output: 'No painting model is configured.',
      callProviderMetadata: mcpMeta
    },
    { type: 'text', text: 'Done.' }
  ] as CherryMessagePart[]

  const { container } = render(tree(parts, { live: false }))

  expect(screen.queryByText(i18n.t('chat.input.tools.generate_image.title'))).toBeNull()
  expect(container.querySelectorAll('img')).toHaveLength(0)

  fireEvent.click(screen.getByTestId('completed-process-trigger'))
  const subfold = screen.queryByTestId('tool-subfold-trigger')
  if (subfold) fireEvent.click(subfold)

  expect(screen.getAllByText(i18n.t('chat.input.tools.generate_image.failed'))).toHaveLength(2)
  expect(container.querySelectorAll('img')).toHaveLength(0)
})
