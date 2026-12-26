import { render, renderHook } from '@testing-library/react'
import React, { type ReactNode } from 'react'
import { describe, expect, it } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import {
  MessageListProvider,
  useMessagePriorCitationParts,
  useMessageListActions,
  useOptionalIsAgentToolFlowActive,
  useOptionalMarkdownActions,
  useOptionalMessageFileActions,
  useOptionalMessageListActions,
  useOptionalMessageListTopicId
} from '../MessageListProvider'
import { defaultMessageRenderConfig, type MessageListItem, type MessageListProviderValue } from '../types'

const item = (id: string): MessageListItem => ({
  id,
  role: 'assistant',
  topicId: 'topic-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  status: 'success'
})

const searchPart = (toolCallId: string): CherryMessagePart =>
  ({
    type: 'tool-web_search',
    toolCallId,
    state: 'output-available',
    input: { query: 'q' },
    output: [{ id: `${toolCallId}-1`, title: 'First', url: 'https://a.com/x', content: 'alpha' }]
  }) as never

const textPart = (text: string): CherryMessagePart => ({ type: 'text', text }) as never

type ProviderState = Pick<MessageListProviderValue['state'], 'messages' | 'partsByMessageId' | 'streamingLayers'>

const createValue = (state: ProviderState): MessageListProviderValue => ({
  state: {
    topic: { id: 'topic-1', name: 'Topic' } as MessageListProviderValue['state']['topic'],
    messageNavigation: 'none',
    estimateSize: 400,
    overscan: 0,
    loadOlderDelayMs: 0,
    loadingResetDelayMs: 0,
    renderConfig: defaultMessageRenderConfig,
    ...state
  },
  actions: {},
  meta: { selectionLayer: false }
})

const renderPriorParts = (messageId: string, initialState: ProviderState) => {
  let state = initialState
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MessageListProvider value={createValue(state)}>{children}</MessageListProvider>
  )
  const hook = renderHook(() => useMessagePriorCitationParts(messageId), { wrapper })
  return {
    ...hook,
    update: (nextState: ProviderState) => {
      state = nextState
      hook.rerender()
    }
  }
}

describe('useMessagePriorCitationParts', () => {
  const searched = searchPart('search-1')

  it("exposes earlier messages' citable tool parts in list order and nothing from later ones", () => {
    const messages = [item('m1'), item('m2'), item('m3')]
    const partsByMessageId = {
      m1: [searched, textPart('answer')],
      m2: [textPart('follow-up')],
      m3: [searchPart('search-3')]
    }

    expect(renderPriorParts('m1', { messages, partsByMessageId }).result.current).toEqual([])
    expect(renderPriorParts('m2', { messages, partsByMessageId }).result.current).toEqual([searched])
  })

  it('keeps the same array across streaming chunks that only change text', () => {
    const messages = [item('m1'), item('m2')]
    const hook = renderPriorParts('m2', {
      messages,
      partsByMessageId: { m1: [searched], m2: [textPart('fol')] }
    })
    const first = hook.result.current

    // A chunk hands the provider fresh containers but the same settled tool part.
    hook.update({ messages: [...messages], partsByMessageId: { m1: [searched], m2: [textPart('follow-up')] } })

    expect(hook.result.current).toBe(first)
  })

  it('reads the history layer rather than the live overlay when streaming layers are present', () => {
    const messages = [item('m1'), item('m2')]
    const liveOnly = searchPart('live')
    const hook = renderPriorParts('m2', {
      messages,
      partsByMessageId: { m1: [searched, liveOnly], m2: [] },
      streamingLayers: { historyPartsByMessageId: { m1: [searched], m2: [] }, liveMessageIds: ['m1'] }
    })

    expect(hook.result.current).toEqual([searched])
  })

  it('returns an empty array outside a provider', () => {
    expect(renderHook(() => useMessagePriorCitationParts('m1')).result.current).toEqual([])
  })
})

describe('MessageListProvider context isolation', () => {
  it('uses the latest selection callback without dispatching across topic switches', () => {
    const value = createValue({ messages: [], partsByMessageId: {} })
    const calls: string[] = []
    let select: MessageListProviderValue['actions']['selectMessage']
    function Row() {
      select = useMessageListActions('frame').selectMessage
      return null
    }
    const row = <Row />
    const tree = (id: string, label: string) => (
      <MessageListProvider
        value={{
          ...value,
          state: { ...value.state, topic: { ...value.state.topic, id } },
          actions: {
            selectMessage: () => {
              calls.push(label)
            }
          }
        }}>
        {row}
      </MessageListProvider>
    )
    const view = render(tree('a', 'old'))
    const first = select!
    view.rerender(tree('a', 'new'))
    first('row', true)
    view.rerender(tree('b', 'other'))
    first('row', true)
    select!('row', true)
    expect(calls).toEqual(['new', 'other'])
  })

  it('updates tool and menu consumers independently', () => {
    const value = createValue({ messages: [], partsByMessageId: {} })
    let tools = 0
    let menus = 0
    function Tool() {
      const actions = useOptionalMessageListActions('tool')
      tools++
      return actions?.openDiffReview ? 'review' : null
    }
    function Menu() {
      const actions = useMessageListActions('menu')
      menus++
      return actions.deleteMessage ? 'delete' : null
    }
    const children = (
      <>
        <Tool />
        <Menu />
      </>
    )
    const tree = (actions: MessageListProviderValue['actions']) => (
      <MessageListProvider value={{ ...value, actions }}>{children}</MessageListProvider>
    )
    const view = render(tree({}))
    tools = menus = 0
    const deleteMessage = async () => {}
    view.rerender(tree({ deleteMessage }))
    expect(view.container).toHaveTextContent('delete')
    expect(tools).toBe(0)
    menus = 0
    view.rerender(tree({ deleteMessage, openDiffReview: () => {} }))
    expect(view.container).toHaveTextContent('review')
    expect(menus).toBe(0)
  })

  it.each([10, 100])('isolates %i historical Markdown hosts from a live chunk and edit policy changes', (count) => {
    const messages = Array.from({ length: count + 1 }, (_, index) => item(String(index)))
    const value = createValue({ messages, partsByMessageId: {} })
    let renders = 0
    const Host = React.memo(function Host() {
      const actions = useOptionalMarkdownActions()
      renders++
      return <span>{actions?.openExternalUrl ? 'enabled' : 'disabled'}</span>
    })
    const hosts = messages.slice(0, count).map((message) => <Host key={message.id} />)
    const tree = (next: MessageListProviderValue) => <MessageListProvider value={next}>{hosts}</MessageListProvider>
    const view = render(tree(value))
    renders = 0
    view.rerender(tree({ ...value, state: { ...value.state, partsByMessageId: { [count]: [textPart('new token')] } } }))
    expect(renders).toBe(0)
    view.rerender(tree({ ...value, actions: { canEditMessage: () => false } }))
    expect(renders).toBe(0)
    view.rerender(tree({ ...value, actions: { openExternalUrl: async () => {} } }))
    expect(view.getAllByText('enabled')).toHaveLength(count)
  })

  it('keeps file links isolated from editing changes while following workspace changes', () => {
    const value = createValue({ messages: [], partsByMessageId: {} })
    const actions = { resolvePath: (path: string) => '/a/' + path }
    let renders = 0
    const FileLink = React.memo(function FileLink() {
      const files = useOptionalMessageFileActions()
      renders++
      return <span>{files?.resolvePath?.('report.ts')}</span>
    })
    const tree = (next: MessageListProviderValue['actions']) => (
      <MessageListProvider value={{ ...value, actions: next }}>
        <FileLink />
      </MessageListProvider>
    )
    const { rerender, getByText } = render(tree(actions))
    const before = renders
    rerender(tree({ ...actions, canEditMessage: () => true }))
    expect(renders).toBe(before)
    rerender(tree({ resolvePath: (path) => '/b/' + path }))
    expect(getByText('/b/report.ts')).toBeInTheDocument()
  })

  it('keeps topicId subscribers isolated from activeTurnStatus changes and actions isolated from active-flow toggles', () => {
    let topicRenders = 0
    let actionsRenders = 0
    let flowRenders = 0
    let latestActions: MessageListProviderValue['actions'] | undefined

    const TopicConsumer = React.memo(function TopicConsumer() {
      topicRenders += 1
      const topicId = useOptionalMessageListTopicId()
      return <span data-testid="topic-id">{topicId}</span>
    })
    const ActionsConsumer = React.memo(function ActionsConsumer() {
      actionsRenders += 1
      latestActions = useOptionalMessageListActions()
      return null
    })
    const FlowConsumer = React.memo(function FlowConsumer() {
      flowRenders += 1
      const isFlowActive = useOptionalIsAgentToolFlowActive()
      return <span data-testid="flow-active">{String(isFlowActive?.('call-1') ?? false)}</span>
    })

    const actions = { openAgentToolFlow: () => {} }
    const baseState: MessageListProviderValue['state'] = {
      topic: { id: 'topic-isolated', name: 'Topic' } as MessageListProviderValue['state']['topic'],
      messages: [item('m1')],
      partsByMessageId: {},
      messageNavigation: 'none',
      estimateSize: 400,
      overscan: 0,
      loadOlderDelayMs: 0,
      loadingResetDelayMs: 0,
      renderConfig: defaultMessageRenderConfig,
      isAgentToolFlowActive: (id) => id === 'call-1'
    }
    const meta = { selectionLayer: false }
    const tree = (
      <>
        <TopicConsumer />
        <ActionsConsumer />
        <FlowConsumer />
      </>
    )

    const { rerender, getByTestId } = render(
      <MessageListProvider value={{ state: baseState, actions, meta }}>{tree}</MessageListProvider>
    )

    expect(topicRenders).toBe(1)
    expect(actionsRenders).toBe(1)
    expect(flowRenders).toBe(1)
    expect(getByTestId('topic-id')).toHaveTextContent('topic-isolated')
    expect(getByTestId('flow-active')).toHaveTextContent('true')

    // Changing activeTurnStatus / isAgentToolFlowActive must NOT re-render TopicConsumer or ActionsConsumer.
    rerender(
      <MessageListProvider
        value={{
          state: {
            ...baseState,
            activeTurnStatus: () => null,
            isAgentToolFlowActive: (id) => id === 'call-2'
          },
          actions,
          meta
        }}>
        {tree}
      </MessageListProvider>
    )

    expect(topicRenders).toBe(1)
    expect(actionsRenders).toBe(1)
    expect(flowRenders).toBe(2)
    expect(latestActions).toBe(actions)
    expect(getByTestId('flow-active')).toHaveTextContent('false')
  })
})
