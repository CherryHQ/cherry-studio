import { render, renderHook } from '@testing-library/react'
import { expect, it } from 'vitest'

import { MessageListProvider, useMessageItemActions } from '@renderer/components/chat/messages/MessageListProvider'
import type { MessageListItem } from '@renderer/components/chat/messages/types'
import type { Topic } from '@renderer/types/topic'
import type { CherryUIMessage } from '@shared/data/types/message'

import { useAgentMessageListProviderValue } from '../agentMessageListAdapter'

it('offers editing on earlier user messages and disables it while the session is busy', () => {
  const messages: CherryUIMessage[] = [
    { id: 'user-a', role: 'user', parts: [{ type: 'text', text: 'Question A' }] },
    { id: 'assistant-a', role: 'assistant', parts: [{ type: 'text', text: 'Answer A' }] },
    { id: 'user-b', role: 'user', parts: [{ type: 'text', text: 'Question B' }] }
  ]
  const { result, rerender } = renderHook(
    ({ editBusy }) =>
      useAgentMessageListProviderValue({
        topic: { id: 'agent-session:source', assistantId: 'agent-1', name: 'Source', messages: [] } as unknown as Topic,
        messages,
        historyActions: {
          'user-a': { fork: 'not_turn_boundary', edit: null },
          'user-b': { fork: 'not_turn_boundary', edit: null }
        },
        partsByMessageId: {},
        isLoading: false,
        messageNavigation: 'anchor',
        startEditing: async () => {},
        editBusy
      }),
    { initialProps: { editBusy: false } }
  )
  const [firstUser, assistant, lastUser] = result.current.state.messages
  expect(result.current.actions.canEditMessage!(firstUser)).toBe(true)
  expect(result.current.actions.canEditMessage!(lastUser)).toBe(true)
  expect(result.current.actions.canEditMessage!(assistant)).toBe(false)
  rerender({ editBusy: true })
  expect(result.current.actions.canEditMessage!(firstUser)).toBe(false)
})

it('disables editing on other user messages while isEditing is true even when editBusy is false and re-enables on cancel', () => {
  const messages: CherryUIMessage[] = [
    { id: 'user-a', role: 'user', parts: [{ type: 'text', text: 'Question A' }] },
    { id: 'assistant-a', role: 'assistant', parts: [{ type: 'text', text: 'Answer A' }] },
    { id: 'user-b', role: 'user', parts: [{ type: 'text', text: 'Question B' }] }
  ]
  const { result, rerender } = renderHook(
    ({ editBusy, isEditing }) =>
      useAgentMessageListProviderValue({
        topic: { id: 'agent-session:source', assistantId: 'agent-1', name: 'Source', messages: [] } as unknown as Topic,
        messages,
        historyActions: {
          'user-a': { fork: 'not_turn_boundary', edit: null },
          'user-b': { fork: 'not_turn_boundary', edit: null }
        },
        partsByMessageId: {},
        isLoading: false,
        messageNavigation: 'anchor',
        startEditing: async () => {},
        editBusy,
        isEditing
      }),
    { initialProps: { editBusy: false, isEditing: false } }
  )
  const [firstUser, , lastUser] = result.current.state.messages
  expect(result.current.actions.canEditMessage!(firstUser)).toBe(true)
  expect(result.current.actions.canEditMessage!(lastUser)).toBe(true)

  rerender({ editBusy: false, isEditing: true })
  expect(result.current.actions.canEditMessage!(firstUser)).toBe(false)
  expect(result.current.actions.canEditMessage!(lastUser)).toBe(false)

  rerender({ editBusy: false, isEditing: false })
  expect(result.current.actions.canEditMessage!(firstUser)).toBe(true)
  expect(result.current.actions.canEditMessage!(lastUser)).toBe(true)
})

it('does not offer edit without Main checkpoint approval, including unsupported Durable history', () => {
  const { result } = renderHook(() =>
    useAgentMessageListProviderValue({
      topic: { id: 'agent-session:source', assistantId: 'agent-1', name: 'Source', messages: [] } as unknown as Topic,
      messages: [{ id: 'user', role: 'user', parts: [] }],
      partsByMessageId: {},
      isLoading: false,
      messageNavigation: 'anchor',
      startEditing: async () => {},
      historyActions: { user: { fork: 'unsupported_checkpoint', edit: 'checkpoint_unsupported' } }
    })
  )
  expect(result.current.actions.canEditMessage!(result.current.state.messages[0])).toBe(false)
})

it('updates only the affected edit or source fork subscribers', () => {
  const topic = { id: 'agent-session:scope', assistantId: 'agent-1', name: 'Source', messages: [] } as unknown as Topic
  const messages: CherryUIMessage[] = []
  const startEditing = async () => {}
  const partsByMessageId = {}
  const counts = new Map<string, number>()
  function Menu({ message }: { message: MessageListItem }) {
    const actions = useMessageItemActions('menu', message)
    counts.set(message.id, (counts.get(message.id) ?? 0) + 1)
    const fork = actions.forkSession?.availability(message)
    const enabled =
      message.role === 'user' ? actions.canEditMessage?.(message) : fork && typeof fork === 'object' && fork.enabled
    return (
      <span>
        {message.id}:{enabled ? 'yes' : 'no'}
      </span>
    )
  }
  const rows = ['a', 'b', 'segment'].map((id) => (
    <Menu
      key={id}
      message={{
        id,
        role: id === 'segment' ? 'assistant' : 'user',
        sourceMessageId: id === 'segment' ? 'run' : undefined,
        topicId: topic.id,
        createdAt: '',
        status: 'success'
      }}
    />
  ))
  function List({ busy = false, deny = false, allowFork = false }) {
    const value = useAgentMessageListProviderValue({
      topic,
      messages,
      partsByMessageId,
      isLoading: false,
      messageNavigation: 'none',
      startEditing,
      editBusy: busy,
      historyActions: {
        a: { edit: deny ? 'busy' : null, fork: 'not_turn_boundary' },
        b: { edit: null, fork: 'not_turn_boundary' },
        run: { edit: 'busy', fork: allowFork ? null : 'unsupported_checkpoint' }
      }
    })
    return <MessageListProvider value={value}>{rows}</MessageListProvider>
  }
  const view = render(<List />)
  expect(view.container).toHaveTextContent('a:yesb:yessegment:no')
  counts.clear()
  view.rerender(<List deny />)
  expect(view.container).toHaveTextContent('a:nob:yessegment:no')
  expect([...counts.keys()]).toEqual(['a'])
  counts.clear()
  view.rerender(<List deny allowFork />)
  expect(view.container).toHaveTextContent('a:nob:yessegment:yes')
  expect([...counts.keys()]).toEqual(['segment'])
  counts.clear()
  view.rerender(<List deny allowFork busy />)
  expect(view.container).toHaveTextContent('a:nob:nosegment:yes')
  expect([...counts.keys()]).toEqual(['b'])
})

it('refreshes Fork availability for failed replies when history actions update', () => {
  const topic = {
    id: 'agent-session:error-refresh',
    assistantId: 'agent-1',
    name: 'Source',
    messages: []
  } as unknown as Topic
  const counts = new Map<string, number>()
  function Menu({ message }: { message: MessageListItem }) {
    const actions = useMessageItemActions('menu', message)
    counts.set(message.id, (counts.get(message.id) ?? 0) + 1)
    const fork = actions.forkSession?.availability(message)
    const enabled = fork && typeof fork === 'object' && fork.enabled
    return (
      <span>
        {message.id}:{enabled ? 'yes' : 'no'}
      </span>
    )
  }
  const failed = {
    id: 'failed-reply',
    role: 'assistant',
    sourceMessageId: 'failed-reply',
    topicId: topic.id,
    createdAt: '',
    status: 'error'
  } as MessageListItem
  function List({ fork }: { fork: 'unsupported_checkpoint' | null }) {
    const value = useAgentMessageListProviderValue({
      topic,
      messages: [],
      partsByMessageId: {},
      isLoading: false,
      messageNavigation: 'none',
      historyActions: { 'failed-reply': { edit: 'invalid_target', fork } }
    })
    return (
      <MessageListProvider value={value}>
        <Menu message={failed} />
      </MessageListProvider>
    )
  }
  const view = render(<List fork="unsupported_checkpoint" />)
  expect(view.container).toHaveTextContent('failed-reply:no')
  counts.clear()
  view.rerender(<List fork={null} />)
  expect(view.container).toHaveTextContent('failed-reply:yes')
  expect([...counts.keys()]).toEqual(['failed-reply'])
})
