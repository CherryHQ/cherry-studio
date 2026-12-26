import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'

import type * as Ui from '@cherrystudio/ui'

import { MessageListProvider } from '../../MessageListProvider'
import {
  DEFAULT_MESSAGE_LIST_CONFIG,
  defaultMessageRenderConfig,
  type MessageListItem,
  type MessageListState
} from '../../types'
import MessageGroupMenuBar from '../MessageGroupMenuBar'
import MessageGroupModelList from '../MessageGroupModelList'

vi.mock('@cherrystudio/ui', async (original) => original<typeof Ui>())

const CONTEXT_TIP = 'In this group of messages, this message will be selected to join the context'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      (
        ({
          'chat.message.useful.tip': CONTEXT_TIP,
          'message.message.multi_model_style.fold.expand': 'Switch to expanded tabs',
          'message.message.multi_model_style.fold.compress': 'Switch to compact tabs'
        }) as Record<string, string>
      )[key] ?? key
  })
}))

vi.mock('@renderer/components/Avatar/ModelAvatar', () => ({
  default: () => <span data-testid="model-avatar" />
}))

const messages: MessageListItem[] = ['glm-5', 'gpt-5'].map((name) => ({
  id: name,
  role: 'assistant',
  topicId: 'topic-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  status: 'success',
  model: { id: name, name, provider: 'p' }
}))

function FoldGroup() {
  const [renderConfig, updateRenderConfig] = useState(defaultMessageRenderConfig)
  return (
    <MessageListProvider
      value={{
        state: {
          ...DEFAULT_MESSAGE_LIST_CONFIG,
          topic: { id: 'topic-1' } as MessageListState['topic'],
          messageNavigation: '',
          messages,
          partsByMessageId: {},
          renderConfig
        },
        actions: {
          updateRenderConfig: (updates) => updateRenderConfig((config) => ({ ...config, ...updates }))
        },
        meta: { selectionLayer: false }
      }}>
      <MessageGroupMenuBar
        multiModelMessageStyle="fold"
        setMultiModelMessageStyle={() => {}}
        messages={messages}
        selectMessageId="glm-5"
        setSelectedMessage={() => {}}
      />
    </MessageListProvider>
  )
}

it('updates fold tab names when the display toggle changes the list configuration', async () => {
  const user = userEvent.setup()
  render(<FoldGroup />)
  expect(screen.getByText('gpt-5')).not.toHaveClass('sr-only')

  await user.click(screen.getByRole('button', { name: 'Switch to compact tabs' }))
  expect(screen.getByRole('radio', { name: 'gpt-5' })).toBeInTheDocument()
  // vitest.config.ts disables Tailwind in jsdom, so check the visually hidden utility directly.
  expect(screen.getByText('gpt-5')).toHaveClass('sr-only')
  expect(screen.getByText('glm-5')).not.toHaveClass('sr-only')

  await user.click(screen.getByRole('button', { name: 'Switch to expanded tabs' }))
  expect(screen.getByText('gpt-5')).not.toHaveClass('sr-only')
})

it('keeps compact replies identifiable on hover and selectable', async () => {
  const user = userEvent.setup()
  const setSelectedMessage = vi.fn()
  render(
    <MessageGroupModelList
      messages={messages}
      selectMessageId="glm-5"
      setSelectedMessage={setSelectedMessage}
      displayMode="compact"
    />
  )

  const selectedTab = screen.getByRole('radio', { name: 'glm-5' })
  expect(selectedTab).toHaveAttribute('aria-checked', 'true')

  const unselectedTab = screen.getByRole('radio', { name: 'gpt-5' })
  expect(unselectedTab).toHaveAttribute('aria-checked', 'false')
  expect(within(unselectedTab).getByText('gpt-5')).toHaveClass('sr-only')
  await user.hover(within(unselectedTab).getByTestId('model-avatar'))
  expect(await screen.findByRole('tooltip')).toHaveTextContent('gpt-5')
  await user.click(unselectedTab)
  expect(setSelectedMessage).toHaveBeenCalledWith(messages[1])
})

it.each(['expanded', 'compact'] as const)('distinguishes same-named Fold replies in %s mode', async (displayMode) => {
  const user = userEvent.setup()
  const replies: MessageListItem[] = ['Channel One', 'Channel Two'].map((providerName, index) => ({
    ...messages[index],
    model: { id: 'same', name: 'Same model', provider: `p${index}` },
    messageSnapshot: {
      id: 'assistant',
      name: 'Assistant',
      model: {
        id: 'same',
        name: 'Same model',
        provider: `p${index}`,
        providerName
      }
    }
  }))
  render(
    <MessageGroupModelList
      messages={replies}
      selectMessageId={replies[0].id}
      setSelectedMessage={() => {}}
      displayMode={displayMode}
    />
  )
  expect(screen.getByText('Same model | Channel One')).toBeVisible()
  if (displayMode === 'expanded') expect(screen.getByText('Same model | Channel Two')).toBeVisible()
  else {
    await user.hover(within(screen.getAllByRole('radio')[1]).getByTestId('model-avatar'))
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Same model | Channel Two')
  }
})

it.each(['expanded', 'compact'] as const)(
  'keeps the context indicator on the active branch while browsing in %s mode',
  async (displayMode) => {
    const user = userEvent.setup()
    const [glm5, gpt5] = messages

    function BrowsableModelList({ replies }: { replies: MessageListItem[] }) {
      const [selectMessageId, setSelectMessageId] = useState('glm-5')
      return (
        <MessageGroupModelList
          messages={replies}
          selectMessageId={selectMessageId}
          setSelectedMessage={(message) => setSelectMessageId(message.id)}
          displayMode={displayMode}
        />
      )
    }

    function expectTab(name: string, checked: boolean, hasContextIndicator: boolean) {
      const tab = screen.getByRole('radio', { name })
      expect(tab).toHaveAttribute('aria-checked', String(checked))
      const indicator = within(tab).queryByTestId('fold-context-indicator')
      if (hasContextIndicator) {
        expect(indicator).toBeVisible()
      } else {
        expect(indicator).not.toBeInTheDocument()
      }
    }

    const { rerender } = render(
      <BrowsableModelList
        replies={[
          { ...glm5, isActiveBranch: true },
          { ...gpt5, isActiveBranch: false }
        ]}
      />
    )
    expectTab(`glm-5 ${CONTEXT_TIP}`, true, true)
    expectTab('gpt-5', false, false)

    await user.click(screen.getByRole('radio', { name: 'gpt-5' }))
    expectTab(`glm-5 ${CONTEXT_TIP}`, false, true)
    expectTab('gpt-5', true, false)

    rerender(
      <BrowsableModelList
        replies={[
          { ...glm5, isActiveBranch: false },
          { ...gpt5, isActiveBranch: true }
        ]}
      />
    )
    expectTab('glm-5', false, false)
    expectTab(`gpt-5 ${CONTEXT_TIP}`, true, true)

    await user.click(screen.getByRole('radio', { name: 'glm-5' }))
    expectTab('glm-5', true, false)
    expectTab(`gpt-5 ${CONTEXT_TIP}`, false, true)
  }
)

it('renders no context indicator when no reply is marked as the active branch', () => {
  const [glm5, gpt5] = messages
  render(
    <MessageGroupModelList
      messages={[{ ...glm5, isActiveBranch: false }, { ...gpt5 }]}
      selectMessageId="glm-5"
      setSelectedMessage={() => {}}
      displayMode="expanded"
    />
  )

  expect(screen.getByRole('radio', { name: 'glm-5' })).toBeInTheDocument()
  expect(screen.getByRole('radio', { name: 'gpt-5' })).toBeInTheDocument()
  expect(screen.queryByTestId('fold-context-indicator')).not.toBeInTheDocument()
})
