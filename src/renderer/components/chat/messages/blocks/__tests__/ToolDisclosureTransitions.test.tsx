import { projectionIpc } from '@test-mocks/renderer/ProjectionIpc'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { ProjectionReaderProvider } from '@renderer/hooks/agent/ProjectionReaderProvider'
import { MessageProjectionService } from '@renderer/services/aiTransport/MessageProjectionService'
import { invalidateCachedMessageUiStates } from '@renderer/services/messageUiStateCache'
import { WEB_SEARCH_TOOL_NAME } from '@shared/ai/builtinTools'
import type { CherryMessagePart } from '@shared/data/types/message'

import { MessageListProvider } from '../../MessageListProvider'
import { defaultMessageRenderConfig, type MessageListItem, type MessageListProviderValue } from '../../types'
import { BackgroundShellContext } from '../BackgroundShellContext'
import { MessagePartsScopeProvider } from '../MessagePartsContext'
import MessagePartsRenderer from '../MessagePartsRenderer'

vi.mock('@data/hooks/usePreference', () => ({ usePreference: () => [false, vi.fn()] }))
const id = 'transition'
afterEach(() => invalidateCachedMessageUiStates([id, 'previous']))

function tree(
  parts: CherryMessagePart[],
  { background = false, beforeSteer = false, earlier = false, live = true } = {}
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
      renderConfig: { ...defaultMessageRenderConfig, expandLiveToolSteps: true, keepIntermediateAssistantText: true },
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
        {messages.map((row) => (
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

it('groups annotated reads in projected history and keeps all files accessible', async () => {
  const parts = [
    read,
    { ...read, toolCallId: 'other', input: { file_path: 'other.ts', intent: 'Compare versions' } }
  ] as CherryMessagePart[]
  const { reader, stop } = await project(parts)
  try {
    render(<ProjectionReaderProvider reader={reader}>{tree(parts, { live: false })}</ProjectionReaderProvider>)
    fireEvent.click(screen.getByTestId('completed-process-trigger'))
    const trigger = screen.getByTestId('explore-tool-fold-trigger')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(trigger)
    expect(await screen.findByText('test.ts', { selector: 'span' })).toBeVisible()
    expect(await screen.findByText('other.ts', { selector: 'span' })).toBeVisible()
    expect(screen.queryByText('Compare versions')).toBeNull()
  } finally {
    stop()
  }
})

it('preserves an explicit close when the first addressed command detaches', async () => {
  const parts = [shell, read]
  const { reader, stop } = await project(parts)
  const show = (promoted: boolean) => (
    <ProjectionReaderProvider reader={reader}>{tree(parts, { background: promoted })}</ProjectionReaderProvider>
  )
  try {
    const { rerender } = render(show(false))
    const header = () => screen.getByTestId('live-tool-group-header')
    fireEvent.click(header())
    rerender(show(true))
    expect(header()).toHaveAttribute('aria-expanded', 'false')
    expect(await screen.findByText('pnpm test')).toBeVisible()
    expect(screen.queryByText('Run the suite')).toBeNull()
  } finally {
    stop()
  }
})

it('keeps the terminal expanded without reviving legacy intent on promotion', async () => {
  const parts = [shell, read]
  const { rerender } = render(tree(parts))
  const trigger = () => screen.getByText('pnpm test').closest('button')!
  await screen.findByText('pnpm test')
  fireEvent.click(trigger())
  expect(trigger()).toHaveAttribute('aria-expanded', 'true')
  rerender(tree(parts, { background: true }))
  await screen.findByText('pnpm test')
  expect(trigger()).toHaveAttribute('aria-expanded', 'true')
  expect(screen.queryByText('Run the suite')).toBeNull()
})

it('hands off motion from the foreground to just one background command across messages', async () => {
  const { rerender, container } = render(tree([shell, read], { earlier: true, background: true }))
  await screen.findByText('pnpm lint')
  await screen.findByText('pnpm test')
  const animated = () => container.querySelectorAll<HTMLElement>('.animation-shimmer')
  expect(animated()).toHaveLength(1)
  expect(screen.getByTestId('process-header')).toContainElement(animated()[0])
  rerender(tree([shell, read], { earlier: true, background: true, live: false }))
  expect(animated()).toHaveLength(1)
  expect(animated()[0].closest('[data-block-id]')).toHaveTextContent('pnpm lint')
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
  const { rerender } = render(tree([a, b]))
  const trigger = () => screen.getByText('second query').closest('button')!
  await screen.findByText('second query')
  trigger().focus()
  fireEvent.click(trigger())
  expect(await screen.findByText('Source B')).toBeVisible()
  rerender(tree([{ ...a, state: 'output-error', errorText: 'failed' } as CherryMessagePart, b]))
  await waitFor(() => expect(trigger()).toHaveAttribute('aria-expanded', 'true'))
  expect(trigger()).toHaveFocus()
  expect(screen.getByText('Source B')).toBeVisible()
})

it('keeps an addressed session shortcut after a steer until its group opens', async () => {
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
    expect(screen.getByTestId('session-result-cards')).toBeVisible()
    fireEvent.click(screen.getByTestId('completed-process-trigger'))
    expect(screen.queryByTestId('session-result-cards')).toBeNull()
  } finally {
    stop()
  }
})
