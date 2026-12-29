import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import type { Topic } from '@renderer/types/topic'

import { MessageListProvider } from '../../MessageListProvider'
import {
  defaultMessageMenuConfig,
  defaultMessageRenderConfig,
  type MessageListItem,
  type MessageListProviderValue
} from '../../types'
import MessageFrame from '../MessageFrame'

vi.mock('../MessageContent', () => ({ default: () => null }))
vi.mock('@cherrystudio/ui', () => ({
  Button: ({ children }: { children?: React.ReactNode }) => <button type="button">{children}</button>,
  ScrollArea: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Tooltip: ({ children }: { children?: React.ReactNode }) => <>{children}</>
}))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() } }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => (values ? `${key} ${Object.values(values).join(' ')}` : key),
    i18n: { language: 'en-US' }
  })
}))

function renderFrame(message: MessageListItem) {
  const value: MessageListProviderValue = {
    state: {
      topic: { id: 'topic-1', name: 'Topic', messages: [] } as unknown as Topic,
      messages: [message],
      partsByMessageId: {},
      hasOlder: false,
      messageNavigation: 'none',
      estimateSize: 0,
      overscan: 0,
      loadOlderDelayMs: 0,
      loadingResetDelayMs: 0,
      renderConfig: { ...defaultMessageRenderConfig, messageStyle: 'bubble', showMessageHeader: false },
      selection: { enabled: false, isMultiSelectMode: false, selectedMessageIds: [] },
      menuConfig: defaultMessageMenuConfig,
      getMessageUiState: () => ({}),
      translationLanguages: []
    },
    actions: { copyText: vi.fn() },
    meta: { selectionLayer: false }
  }

  return render(
    <MessageListProvider value={value}>
      <MessageFrame message={message} isLatestAssistantMessage />
    </MessageListProvider>
  )
}

const base: MessageListItem = {
  id: 'assistant-1',
  role: 'assistant',
  topicId: 'topic-1',
  parentId: null,
  createdAt: '2026-01-01T09:30:00',
  status: 'success'
}

it('opens the background-work divider to list the tasks the turn continued', () => {
  renderFrame({
    ...base,
    turnOrigin: {
      kind: 'background-work',
      tasks: [
        {
          executionId: 'exec-1',
          command: 'sleep 60; echo E2E_BG_OK',
          exitCode: 0,
          stopReason: 'root_exited',
          cleanup: 'confirmed',
          cwd: 'C:\\work\\demo',
          startedAt: 1000,
          completedAt: 16000,
          durationMs: 15000,
          outputTail: 'E2E_BG_OK'
        },
        { executionId: 'exec-2', command: 'npm run build', stopReason: 'task_stop' },
        { executionId: 'exec-3', exitCode: 1, cleanup: 'confirmed' }
      ]
    }
  })

  // More than one task: the header counts them.
  expect(screen.getByText('agent.session_turn_origin.background_work_many 3')).toBeInTheDocument()
  expect(screen.queryByText('sleep 60; echo E2E_BG_OK')).toBeNull()

  const divider = document.querySelector('[data-ui="chat.background-work-divider"]')
  fireEvent.click(divider!.querySelector('button')!)

  // The row reads the command the task ran; the execution id stays in the tooltip.
  expect(screen.getByText('sleep 60; echo E2E_BG_OK')).toBeInTheDocument()
  expect(screen.getByText('sleep 60; echo E2E_BG_OK').getAttribute('title')).toBe('sleep 60; echo E2E_BG_OK (exec-1)')
  expect(screen.getByText('npm run build')).toBeInTheDocument()
  expect(screen.queryByText('exec-1')).toBeNull()
  // Without a recorded command the row falls back to the execution id.
  expect(screen.getByText('exec-3')).toBeInTheDocument()
  expect(screen.getByText('agent.background_work.exit_success 0')).toBeInTheDocument()
  expect(screen.getByText('agent.background_work.stopped')).toBeInTheDocument()
  expect(screen.getByText('agent.background_work.exit_failure 1')).toBeInTheDocument()
  expect(screen.getAllByText('agent.background_work.cleaned')).toHaveLength(2)
  // Meta line: duration, short directory, cleaned hint; output tail below it.
  expect(screen.getByText(/15s/)).toBeInTheDocument()
  expect(screen.getByText('…\\work\\demo')).toBeInTheDocument()
  expect(screen.getByText('…\\work\\demo').getAttribute('title')).toBe('C:\\work\\demo')
  expect(screen.getAllByText('agent.background_work.cleaned')[0].getAttribute('title')).toBe(
    'agent.background_work.cleaned_hint'
  )
  expect(screen.getByText('E2E_BG_OK')).toBeInTheDocument()
  // Copy button on the tasks that have a command.
  expect(screen.getAllByText('common.copy')).toHaveLength(2)
})

it('names the signal that ended a task and keeps the plain header for a single task', () => {
  renderFrame({
    ...base,
    id: 'assistant-2',
    turnOrigin: {
      kind: 'background-work',
      tasks: [
        {
          executionId: 'exec-s',
          command: 'kill me',
          exitCode: null,
          signal: 15,
          stopReason: 'root_exited',
          cleanup: 'confirmed',
          durationMs: 125000
        }
      ]
    }
  })

  expect(screen.getByText('agent.session_turn_origin.background_work')).toBeInTheDocument()
  const divider = document.querySelector('[data-ui="chat.background-work-divider"]')
  fireEvent.click(divider!.querySelector('button')!)

  expect(screen.getByText('agent.background_work.signaled SIGTERM')).toBeInTheDocument()
  expect(screen.getByText(/2m 5s/)).toBeInTheDocument()
})

it('draws a plain divider when the turn did not record its tasks', () => {
  renderFrame({ ...base, turnOrigin: { kind: 'background-work' } })

  expect(screen.getByText('agent.session_turn_origin.background_work')).toBeInTheDocument()
  const divider = document.querySelector('[data-ui="chat.background-work-divider"]')
  expect(divider?.querySelector('button')).toBeNull()
})
