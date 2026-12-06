import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as Ui from '@cherrystudio/ui'
import type * as Naming from '@renderer/utils/naming'

import type { MessageListMeta } from '../../types'
import MessageHeader from '../MessageHeader'

const providerState = vi.hoisted(() => ({
  actions: {} as {
    navigateToRoute?: (target: { path: string; query?: Record<string, string> }) => void
    selectMessage?: (messageId: string, selected: boolean) => void
    toggleAuthorProfile?: () => void
  },
  selection: undefined as { isMultiSelectMode: boolean; selectedMessageIds: string[] } | undefined,
  meta: {} as Partial<MessageListMeta>
}))

vi.mock('@cherrystudio/ui', async (original) => {
  const actual = await original<typeof Ui>()
  return {
    Avatar: actual.Avatar,
    AvatarFallback: actual.AvatarFallback,
    AvatarImage: actual.AvatarImage,
    EmojiIcon: actual.EmojiIcon,
    Badge: ({ asChild, children }: { asChild?: boolean; children?: ReactNode }) =>
      asChild ? <>{children}</> : <span>{children}</span>,
    Checkbox: ({
      className,
      ...props
    }: {
      className?: string
      checked?: boolean
      onCheckedChange?: (checked: boolean) => void
      [key: string]: unknown
    }) => {
      const domProps = { ...props }
      delete domProps.checked
      delete domProps.onCheckedChange

      return <div className={className} role="checkbox" {...domProps} />
    },
    EmojiAvatar: ({ children, className }: { children?: ReactNode; className?: string }) => (
      <div className={className}>{children}</div>
    ),
    Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>
  }
})

vi.mock('@renderer/utils/model', () => ({
  getModelLogoRef: () => undefined
}))

vi.mock('@renderer/hooks/useTheme', () => ({
  useTheme: () => ({ theme: 'light' })
}))

vi.mock('@renderer/utils/naming', async (original) => ({
  firstLetter: (value: string) => value.slice(0, 1),
  isEmoji: (await original<typeof Naming>()).isEmoji,
  removeLeadingEmoji: (value: string) => value
}))

vi.mock('../../MessageListProvider', () => ({
  useMessageListActions: () => providerState.actions,
  useOptionalMessageListActions: () => providerState.actions,
  useMessageListMeta: () => ({
    assistantProfile: undefined,
    userProfile: undefined,
    ...providerState.meta
  }),
  useMessageListSelection: () => providerState.selection,
  useMessageRenderConfig: () => ({
    userName: 'User',
    messageStyle: 'plain'
  })
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { agent?: string; session?: string; round?: number }) => {
      if (key === 'agent.session_delivery.from') return `From ${values?.agent} / ${values?.session}`
      if (key === 'agent.session_turn_origin.goal_round') return `Goal round ${values?.round}`
      return key
    }
  })
}))

const createMessage = (role: 'assistant' | 'user' | 'system' = 'assistant', extra: Record<string, unknown> = {}) =>
  ({
    id: 'message-1',
    role,
    createdAt: new Date('2026-06-06T00:00:00.000Z').toISOString(),
    updatedAt: new Date('2026-06-06T00:00:00.000Z').toISOString(),
    ...extra
  }) as Parameters<typeof MessageHeader>[0]['message']

describe('MessageHeader', () => {
  beforeEach(() => {
    providerState.actions = {}
    providerState.selection = undefined
    providerState.meta = {}
  })

  it('attributes historical system records to the system instead of the user', () => {
    render(<MessageHeader message={createMessage('system')} />)
    expect(screen.getByText('chat.message.system')).toBeInTheDocument()
    expect(screen.queryByText('User')).not.toBeInTheDocument()
  })

  it('keeps the body DOM and focus when the Run identity slot becomes visible', () => {
    const message = createMessage('assistant', { messageSnapshot: { id: 'agent', name: 'Run author' } })
    const body = <button type="button">Tool approval</button>
    const view = render(<MessageHeader message={message} showHeader={false} contentSlot={body} />)
    const tool = screen.getByRole('button', { name: 'Tool approval' })
    tool.focus()
    expect(screen.queryByText('Run author')).not.toBeInTheDocument()
    view.rerender(<MessageHeader message={message} showHeader contentSlot={body} />)
    expect(screen.getByText('Run author')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Tool approval' })).toBe(tool)
    expect(tool).toHaveFocus()
  })

  it('updates historical author avatars and restores the snapshot after deletion', () => {
    const message = createMessage('assistant', {
      messageSnapshot: { id: 'agent-1', name: 'Original name', emoji: '🎓' }
    })
    providerState.meta = { authorAvatars: new Map([['agent-1', '🐱']]) }
    const { rerender } = render(<MessageHeader message={message} />)
    expect(screen.getAllByText('🐱')[0]).toBeVisible()
    expect(screen.getByText('Original name')).toBeVisible()

    providerState.meta = { authorAvatars: new Map([['agent-1', '🐶']]) }
    rerender(<MessageHeader message={{ ...message }} />)
    expect(screen.getAllByText('🐶')[0]).toBeVisible()
    expect(screen.queryByText('🐱')).not.toBeInTheDocument()

    providerState.meta = { authorAvatars: new Map([['other-agent', '🐶']]) }
    rerender(<MessageHeader message={{ ...message }} />)
    expect(screen.getAllByText('🎓')[0]).toBeVisible()
    expect(screen.queryByText('🐶')).not.toBeInTheDocument()

    providerState.meta = {}
    rerender(<MessageHeader message={{ ...message }} />)
    expect(screen.getAllByText('🎓')[0]).toBeVisible()
  })

  it('uses an explicit current avatar and retains snapshot images as the fallback', async () => {
    class LoadedImage {
      complete = true
      naturalWidth = 1
      src = ''
      addEventListener() {}
      removeEventListener() {}
    }
    vi.stubGlobal('Image', LoadedImage)
    providerState.meta = {
      assistantProfile: { name: 'Live', avatar: 'file:///live.webp' },
      assistantAvatarSources: new Map([['file:frozen', 'file:///frozen.webp']])
    }
    try {
      const message = createMessage('assistant', {
        messageSnapshot: { id: 'a1', name: 'Frozen', emoji: '🎓', avatarFileId: 'file:frozen' }
      })
      const { rerender } = render(<MessageHeader message={message} />)
      expect(await screen.findByRole('img')).toHaveAttribute('src', 'file:///frozen.webp')
      providerState.meta = { ...providerState.meta, authorAvatars: new Map([['a1', 'file:///live.webp']]) }
      rerender(<MessageHeader message={{ ...message }} />)
      await waitFor(() => expect(screen.getByRole('img')).toHaveAttribute('src', 'file:///live.webp'))
      providerState.meta = { ...providerState.meta, authorAvatars: new Map([['a1', '🤖']]) }
      rerender(<MessageHeader message={{ ...message }} />)
      expect(screen.queryByRole('img')).not.toBeInTheDocument()
      expect(screen.getAllByText('🤖')[0]).toBeVisible()
      providerState.meta = { ...providerState.meta, authorAvatars: undefined }
      rerender(<MessageHeader message={{ ...message }} />)
      await waitFor(() => expect(screen.getByRole('img')).toHaveAttribute('src', 'file:///frozen.webp'))
      fireEvent.error(screen.getByRole('img'))
      expect(screen.getAllByText('🎓')[0]).toBeVisible()
      expect(screen.queryByRole('img')).not.toBeInTheDocument()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('falls back to the frozen emoji when its file is missing', () => {
    providerState.meta = { assistantProfile: { name: 'Live', avatar: 'file:///live.webp' } }
    render(
      <MessageHeader
        message={createMessage('assistant', {
          messageSnapshot: { id: 'a1', name: 'Frozen', emoji: '🎓', avatarFileId: 'file:missing' }
        })}
      />
    )
    expect(screen.getAllByText('🎓')[0]).toBeVisible()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })

  it('uses the live avatar when the message has no snapshot', async () => {
    class LoadedImage {
      complete = true
      naturalWidth = 1
      src = ''
      addEventListener() {}
      removeEventListener() {}
    }
    vi.stubGlobal('Image', LoadedImage)
    providerState.meta = { assistantProfile: { name: 'Live', avatar: 'file:///live.webp' } }
    try {
      render(<MessageHeader message={createMessage()} />)
      expect(await screen.findByRole('img')).toHaveAttribute('src', 'file:///live.webp')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('turns the assistant avatar into the profile toggle only when the conversation offers a profile', () => {
    providerState.meta = { assistantProfile: { name: 'Writer', avatar: '✍️' } }
    const { rerender } = render(<MessageHeader message={createMessage()} />)
    expect(screen.queryByRole('button', { name: 'chat.profile_pane.open' })).toBeNull()

    let opened = 0
    providerState.actions = { toggleAuthorProfile: () => opened++ }
    rerender(<MessageHeader message={createMessage('assistant', { id: 'message-2' })} />)
    fireEvent.click(screen.getByRole('button', { name: 'chat.profile_pane.open' }))
    expect(opened).toBe(1)

    // A user message never opens the Assistant's profile from its own avatar.
    rerender(<MessageHeader message={createMessage('user', { id: 'message-3' })} />)
    expect(screen.queryByRole('button', { name: 'chat.profile_pane.open' })).toBeNull()
  })

  it('explains a runtime-started assistant turn with its origin', () => {
    // A goal round has no user message above it; the badge is the transcript's only explanation.
    const { getByText } = render(
      <MessageHeader message={createMessage('assistant', { turnOrigin: { kind: 'goal-round', round: 2 } })} />
    )
    expect(getByText('Goal round 2')).toBeTruthy()
  })

  it('renders no badge for a background continuation', () => {
    const { queryByText } = render(
      <MessageHeader message={createMessage('assistant', { turnOrigin: { kind: 'background-work' } })} />
    )
    expect(queryByText(/Goal round/)).toBeNull()
    expect(queryByText('agent.session_turn_origin.background_work')).toBeNull()
  })

  it('shows the snapshot assistant name without repeating the model beside it', () => {
    const { getByText, queryByText } = render(
      <MessageHeader
        message={createMessage('assistant', {
          model: { id: 'gpt-4', name: 'GPT-4', provider: 'openai' },
          messageSnapshot: {
            id: 'a1',
            name: 'My Assistant',
            emoji: '🤖',
            model: { id: 'gpt-4', name: 'GPT-4', provider: 'openai' }
          }
        })}
      />
    )
    expect(getByText('My Assistant')).toBeTruthy()
    expect(queryByText('GPT-4')).toBeNull()
  })

  it('shows the model avatar and name beside the assistant when model identity is requested', () => {
    const { getByText } = render(
      <MessageHeader
        showModelIdentity
        message={createMessage('assistant', {
          model: { id: 'gpt-4', name: 'GPT-4', provider: 'openai' },
          messageSnapshot: {
            id: 'a1',
            name: 'My Assistant',
            emoji: '🤖',
            model: { id: 'gpt-4', name: 'GPT-4', provider: 'openai' }
          }
        })}
      />
    )

    expect(getByText('My Assistant')).toBeTruthy()
    expect(getByText('G').closest('[aria-hidden="true"]')).toBeTruthy()
    expect(getByText('GPT-4')).toBeTruthy()
  })

  it('shows the snapshotted provider beside the model when provider identity is available', () => {
    const { getByText } = render(
      <MessageHeader
        showModelIdentity
        message={createMessage('assistant', {
          model: { id: 'gpt-4', name: 'GPT-4', provider: 'openai', providerName: 'OpenAI Relay' },
          messageSnapshot: {
            id: 'a1',
            name: 'My Assistant',
            emoji: '🤖',
            model: {
              id: 'gpt-4',
              name: 'GPT-4',
              provider: 'openai',
              providerName: 'OpenAI Relay'
            }
          }
        })}
      />
    )

    expect(getByText('GPT-4')).toBeTruthy()
    expect(getByText('OpenAI Relay')).toBeTruthy()
    expect(getByText('|', { selector: 'span[aria-hidden="true"]' })).toBeTruthy()
  })

  it('keeps model-only identity when provider metadata is missing', () => {
    const { getByText, queryByText } = render(
      <MessageHeader
        showModelIdentity
        message={createMessage('assistant', {
          model: { id: 'gpt-4', name: 'GPT-4', provider: 'openai' },
          messageSnapshot: {
            id: 'a1',
            name: 'My Assistant',
            emoji: '🤖',
            model: { id: 'gpt-4', name: 'GPT-4', provider: 'openai' }
          }
        })}
      />
    )

    expect(getByText('GPT-4')).toBeTruthy()
    expect(queryByText('OpenAI')).toBeNull()
  })

  it('truncates long provider labels without hiding the model name', () => {
    const longProviderName = 'Very Long Provider Channel Name That Should Truncate'
    const { container, getByText } = render(
      <MessageHeader
        showModelIdentity
        message={createMessage('assistant', {
          model: {
            id: 'gpt-4',
            name: 'GPT-4',
            provider: 'custom-relay',
            providerName: longProviderName
          },
          messageSnapshot: {
            id: 'a1',
            name: 'My Assistant',
            emoji: '🤖',
            model: {
              id: 'gpt-4',
              name: 'GPT-4',
              provider: 'custom-relay',
              providerName: longProviderName
            }
          }
        })}
      />
    )

    expect(getByText('GPT-4')).toBeTruthy()
    const providerLabel = container.querySelector('.max-w-\\[min\\(9rem\\,28vw\\)\\]')
    expect(providerLabel?.textContent).toBe(longProviderName)
  })

  it('keeps provider labels message-local for multi-model replies', () => {
    const { container: firstContainer, getByText: getFirstText } = render(
      <MessageHeader
        showModelIdentity
        message={createMessage('assistant', {
          id: 'assistant-a',
          model: { id: 'gpt-4', name: 'GPT-4', provider: 'openai', providerName: 'OpenAI A' },
          messageSnapshot: {
            id: 'a1',
            name: 'My Assistant',
            emoji: '🤖',
            model: { id: 'gpt-4', name: 'GPT-4', provider: 'openai', providerName: 'OpenAI A' }
          }
        })}
      />
    )
    const { container: secondContainer, getByText: getSecondText } = render(
      <MessageHeader
        showModelIdentity
        message={createMessage('assistant', {
          id: 'assistant-b',
          model: { id: 'gpt-4', name: 'GPT-4', provider: 'openai', providerName: 'OpenAI B' },
          messageSnapshot: {
            id: 'a1',
            name: 'My Assistant',
            emoji: '🤖',
            model: { id: 'gpt-4', name: 'GPT-4', provider: 'openai', providerName: 'OpenAI B' }
          }
        })}
      />
    )

    expect(getFirstText('OpenAI A')).toBeTruthy()
    expect(getSecondText('OpenAI B')).toBeTruthy()
    expect(firstContainer.textContent).toContain('OpenAI A')
    expect(firstContainer.textContent).not.toContain('OpenAI B')
    expect(secondContainer.textContent).toContain('OpenAI B')
    expect(secondContainer.textContent).not.toContain('OpenAI A')
  })

  it('shows the snapshot agent name as primary', () => {
    const { getByText } = render(
      <MessageHeader
        message={createMessage('assistant', {
          model: { id: 'claude', name: 'Claude', provider: 'anthropic' },
          messageSnapshot: {
            id: 'ag1',
            name: 'My Agent',
            model: { id: 'claude', name: 'Claude', provider: 'anthropic' }
          }
        })}
      />
    )
    expect(getByText('My Agent')).toBeTruthy()
  })

  it('marks the real message selection checkbox for drag selection lookup', () => {
    providerState.actions = { selectMessage: vi.fn() }
    providerState.selection = { isMultiSelectMode: true, selectedMessageIds: [] }

    const { container } = render(<MessageHeader message={createMessage()} />)

    expect(container.querySelector('[data-message-select-checkbox]')).not.toBeNull()
  })

  it('shows durable sender attribution without transport status on a received message', () => {
    const sender = { agentId: 'agent-a', sessionId: 'session-a' }
    const { getByText } = render(
      <MessageHeader
        message={createMessage('user', {
          delivery: {
            version: 1,
            sender,
            receiver: { agentId: 'agent-b', sessionId: 'session-b' },
            senderSnapshot: { agentName: 'Agent A', sessionName: 'Research' },
            receiverSnapshot: { agentName: 'Agent B', sessionName: 'Build' },
            replyPolicy: 'none',
            turnRef: null,
            sourceMessageId: null,
            outcome: null,
            error: null,
            statusAt: '2026-06-06T00:00:01.000Z',
            status: 'accepted',
            inReplyTo: null
          }
        })}
      />
    )

    expect(getByText('From Agent A / Research')).toBeTruthy()
  })

  it.each(['accepted', 'failed'] as const)('shows sender attribution for a %s delivery', (status) => {
    providerState.actions = { navigateToRoute: vi.fn() }
    const sender = { agentId: 'agent-a', sessionId: 'session-a' }
    render(
      <MessageHeader
        message={createMessage('user', {
          delivery: {
            version: 1,
            sender,
            receiver: { agentId: 'agent-b', sessionId: 'session-b' },
            senderSnapshot: { agentName: 'Agent A', sessionName: 'Research' },
            receiverSnapshot: { agentName: 'Agent B', sessionName: 'Build' },
            replyPolicy: 'none',
            turnRef: null,
            sourceMessageId: null,
            outcome: status === 'failed' ? 'failed' : null,
            error: status === 'failed' ? { code: 'TARGET_UNAVAILABLE', message: 'No model configured' } : null,
            statusAt: '2026-06-06T00:00:01.000Z',
            status,
            inReplyTo: null
          }
        })}
      />
    )

    expect(screen.getByText('From Agent A / Research')).toBeVisible()
    if (status === 'failed') {
      expect(screen.getByText('agent.session_delivery.status.failed')).toBeVisible()
      expect(screen.getByRole('button', { name: /From Agent A/ })).toHaveAccessibleDescription('No model configured')
    } else {
      expect(screen.queryByText('agent.session_delivery.status.failed')).not.toBeInTheDocument()
    }
  })

  it('opens the sending session from durable attribution', async () => {
    const user = userEvent.setup()
    const navigateToRoute = vi.fn()
    providerState.actions = { navigateToRoute }

    render(
      <MessageHeader
        message={createMessage('user', {
          delivery: {
            version: 1,
            sender: { agentId: 'agent-a', sessionId: 'session-source' },
            receiver: { agentId: 'agent-b', sessionId: 'session-current' },
            senderSnapshot: { agentName: 'Agent A', sessionName: 'Research' },
            receiverSnapshot: { agentName: 'Agent B', sessionName: 'Build' },
            replyPolicy: 'none',
            turnRef: null,
            sourceMessageId: null,
            outcome: null,
            error: null,
            statusAt: '2026-06-06T00:00:01.000Z',
            status: 'accepted',
            inReplyTo: null
          }
        })}
      />
    )

    await user.click(screen.getByRole('button', { name: /From Agent A \/ Research/ }))

    expect(navigateToRoute).toHaveBeenCalledWith({
      path: '/app/agents',
      query: { sessionId: 'session-source' }
    })
  })
})
