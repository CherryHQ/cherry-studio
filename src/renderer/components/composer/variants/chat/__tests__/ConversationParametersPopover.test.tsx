import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import React, { createContext, type ReactNode, use, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryUi from '@cherrystudio/ui'
import { openResourceEditDialog } from '@renderer/components/resourceCatalog/dialogs/ResourceEditDialogEventHost'
import { type Assistant, DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'
import { createUniqueModelId, ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import type { Prompt } from '@shared/data/types/prompt'
import type { TopicSettings } from '@shared/data/types/topic'

import { ConversationParametersPopover } from '../ConversationParametersPopover'

const PopoverMockContext = createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
  open: false,
  setOpen: () => {}
})

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof CherryUi>()
  return {
    ...actual,
    Popover: ({
      open: controlledOpen,
      onOpenChange,
      children
    }: {
      open?: boolean
      onOpenChange?: (next: boolean) => void
      children: ReactNode
    }) => {
      const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
      const open = controlledOpen ?? uncontrolledOpen
      const setOpen = (next: boolean) => {
        if (controlledOpen === undefined) setUncontrolledOpen(next)
        onOpenChange?.(next)
      }
      return React.createElement(PopoverMockContext.Provider, { value: { open, setOpen } }, children)
    },
    PopoverTrigger: ({ children }: { asChild?: boolean; children: ReactNode }) => {
      const { open, setOpen } = use(PopoverMockContext)
      return React.createElement('span', { onClick: () => setOpen(!open) }, children)
    },
    PopoverContent: ({ children, ...props }: { children: ReactNode } & Record<string, unknown>) => {
      const { open } = use(PopoverMockContext)
      if (!open) return null
      return React.createElement('div', { ...props, 'data-testid': 'popover-content' }, children)
    }
  }
})

const t = (key: string) => i18next.t(key)

const mockPrompts = vi.hoisted(() => ({
  data: [] as Prompt[],
  isLoading: false,
  refetch: vi.fn()
}))

const useQueryMock = vi.hoisted(() => vi.fn())
const useDataChangeMock = vi.hoisted(() => vi.fn())

vi.mock('@data/hooks/useDataApi', () => ({
  useQuery: (...args: unknown[]) => useQueryMock(...args),
  useDataChange: (...args: unknown[]) => useDataChangeMock(...args)
}))

vi.mock('@renderer/components/resourceCatalog/dialogs/ResourceEditDialogEventHost', () => ({
  openResourceEditDialog: vi.fn()
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() }
}))

function makeAssistant(overrides: Partial<Assistant> = {}): Assistant {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Helper',
    prompt: 'Assistant default system prompt',
    emoji: '🤖',
    description: '',
    settings: {
      ...DEFAULT_ASSISTANT_SETTINGS,
      enableTemperature: true,
      temperature: 0.7,
      streamOutput: true
    },
    modelId: createUniqueModelId('openai', 'gpt-4o'),
    groupId: null,
    orderKey: 'a0',
    mcpServerIds: [],
    knowledgeBaseIds: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    modelName: 'GPT-4o',
    ...overrides
  }
}

function makeModel(overrides: Partial<Model> = {}): Model {
  return {
    id: createUniqueModelId('openai', 'gpt-4o'),
    providerId: 'openai',
    apiModelId: 'gpt-4o',
    name: 'GPT-4o',
    endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
    ...overrides
  } as Model
}

describe('ConversationParametersPopover', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockPrompts.data = [
      {
        id: '00000000-0000-4000-8000-000000000010',
        title: 'Concise Reviewer',
        content: 'Be concise and cite exact lines.',
        visibility: 'global',
        orderKey: 'a0',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      }
    ]
    useQueryMock.mockImplementation(() => ({
      data: mockPrompts.data,
      isLoading: mockPrompts.isLoading,
      refetch: mockPrompts.refetch
    }))
  })

  it('shows inherited assistant defaults and commits sparse topic overrides', async () => {
    const user = userEvent.setup()
    const onUpdateTopicSettings = vi.fn(async (_settings: TopicSettings | null) => {})
    const assistant = makeAssistant()
    const model = makeModel()

    render(
      <ConversationParametersPopover
        topicId="topic-1"
        assistant={assistant}
        model={model}
        onUpdateTopicSettings={onUpdateTopicSettings}
      />
    )

    const trigger = screen.getByRole('button', { name: t('chat.conversation_params.title') })
    expect(trigger).toHaveAttribute('data-has-overrides', 'false')

    await user.click(trigger)
    expect(screen.getByText(t('chat.conversation_params.title'))).toBeInTheDocument()
    expect(screen.getByRole('button', { name: t('chat.conversation_params.reset_all') })).toBeDisabled()

    // Toggle streaming off
    const streamSwitch = screen.getByRole('switch', { name: t('chat.conversation_params.stream_output') })
    expect(streamSwitch).toBeChecked()
    await user.click(streamSwitch)
    expect(onUpdateTopicSettings).toHaveBeenCalledWith({ streamOutput: false })

    // Toggle temperature off
    const tempSwitch = screen.getByRole('switch', { name: t('chat.conversation_params.temperature') })
    expect(tempSwitch).toBeChecked()
    await user.click(tempSwitch)
    expect(onUpdateTopicSettings).toHaveBeenCalledWith({
      streamOutput: false,
      enableTemperature: false,
      temperature: 0.7
    })

    // Edit system prompt and apply via blur
    const promptInput = screen.getByRole('textbox', { name: t('chat.conversation_params.prompt') })
    await user.type(promptInput, 'Session only instructions')
    fireEvent.blur(promptInput)
    expect(onUpdateTopicSettings).toHaveBeenCalledWith({
      streamOutput: false,
      enableTemperature: false,
      temperature: 0.7,
      prompt: 'Session only instructions'
    })
  })

  it('imports a prompt preset as copied text and supports explicit empty clear vs reset', async () => {
    const user = userEvent.setup()
    const onUpdateTopicSettings = vi.fn(async (_settings: TopicSettings | null) => {})
    const assistant = makeAssistant()
    const model = makeModel()

    const { rerender } = render(
      <ConversationParametersPopover
        topicId="topic-1"
        assistant={assistant}
        model={model}
        onUpdateTopicSettings={onUpdateTopicSettings}
      />
    )

    await user.click(screen.getByRole('button', { name: t('chat.conversation_params.title') }))
    await user.click(screen.getByRole('button', { name: t('chat.conversation_params.import_preset') }))
    await user.click(await screen.findByText('Concise Reviewer'))

    expect(onUpdateTopicSettings).toHaveBeenCalledWith({ prompt: 'Be concise and cite exact lines.' })

    // Rerender with the persisted override, then explicitly clear to ""
    rerender(
      <ConversationParametersPopover
        topicId="topic-1"
        topicSettings={{ prompt: 'Be concise and cite exact lines.' }}
        assistant={assistant}
        model={model}
        onUpdateTopicSettings={onUpdateTopicSettings}
      />
    )

    await user.click(screen.getByRole('button', { name: t('chat.conversation_params.clear_prompt') }))
    expect(onUpdateTopicSettings).toHaveBeenCalledWith({ prompt: '' })

    // Resetting prompt returns null (removes the override completely)
    await user.click(screen.getByRole('button', { name: t('chat.conversation_params.reset_prompt') }))
    expect(onUpdateTopicSettings).toHaveBeenCalledWith(null)
  })

  it('resets all overrides to null and opens the assistant edit dialog', async () => {
    const user = userEvent.setup()
    const onUpdateTopicSettings = vi.fn(async (_settings: TopicSettings | null) => {})
    const assistant = makeAssistant()

    render(
      <ConversationParametersPopover
        topicId="topic-1"
        topicSettings={{ enableTemperature: true, temperature: 0.2, streamOutput: false, prompt: 'Override' }}
        assistant={assistant}
        model={makeModel()}
        onUpdateTopicSettings={onUpdateTopicSettings}
      />
    )

    const trigger = screen.getByRole('button', { name: t('chat.conversation_params.title') })
    expect(trigger).toHaveAttribute('data-has-overrides', 'true')

    await user.click(trigger)
    await user.click(screen.getByRole('button', { name: t('chat.conversation_params.reset_all') }))
    expect(onUpdateTopicSettings).toHaveBeenCalledWith(null)

    await user.click(screen.getByRole('button', { name: t('chat.conversation_params.edit_assistant') }))
    expect(openResourceEditDialog).toHaveBeenCalledWith({ kind: 'assistant', id: assistant.id })
  })

  it('isolates state cleanly when switching topics', async () => {
    const user = userEvent.setup()
    const onUpdateTopicSettings = vi.fn(async (_settings: TopicSettings | null) => {})
    const assistant = makeAssistant()
    const model = makeModel()

    const { rerender } = render(
      <ConversationParametersPopover
        topicId="topic-a"
        topicSettings={{ enableTemperature: true, temperature: 0.2, streamOutput: false, prompt: 'Prompt A' }}
        assistant={assistant}
        model={model}
        onUpdateTopicSettings={onUpdateTopicSettings}
      />
    )

    await user.click(screen.getByRole('button', { name: t('chat.conversation_params.title') }))
    expect(screen.getByRole('textbox', { name: t('chat.conversation_params.prompt') })).toHaveValue('Prompt A')
    expect(screen.getByRole('switch', { name: t('chat.conversation_params.stream_output') })).not.toBeChecked()

    rerender(
      <ConversationParametersPopover
        topicId="topic-b"
        topicSettings={undefined}
        assistant={assistant}
        model={model}
        onUpdateTopicSettings={onUpdateTopicSettings}
      />
    )

    // Popover closes on topic switch and re-opening reflects Topic B / assistant defaults
    await waitFor(() => {
      expect(screen.queryByRole('textbox', { name: t('chat.conversation_params.prompt') })).not.toBeInTheDocument()
    })

    const trigger = screen.getByRole('button', { name: t('chat.conversation_params.title') })
    expect(trigger).toHaveAttribute('data-has-overrides', 'false')

    await user.click(trigger)
    expect(screen.getByRole('textbox', { name: t('chat.conversation_params.prompt') })).toHaveValue('')
    expect(screen.getByRole('switch', { name: t('chat.conversation_params.stream_output') })).toBeChecked()
  })

  it('disables temperature controls on unsupported models while keeping per-field reset available', async () => {
    const user = userEvent.setup()
    const onUpdateTopicSettings = vi.fn(async (_settings: TopicSettings | null) => {})
    const gemini3 = makeModel({
      id: createUniqueModelId('google', 'gemini-3-flash-preview'),
      providerId: 'google',
      apiModelId: 'gemini-3-flash-preview',
      endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]
    })

    render(
      <ConversationParametersPopover
        topicId="topic-1"
        topicSettings={{ enableTemperature: true, temperature: 0.2 }}
        assistant={makeAssistant()}
        model={gemini3}
        onUpdateTopicSettings={onUpdateTopicSettings}
      />
    )

    await user.click(screen.getByRole('button', { name: t('chat.conversation_params.title') }))
    expect(screen.getByText(t('chat.conversation_params.temperature_unsupported'))).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: t('chat.conversation_params.temperature') })).toBeDisabled()

    const resetTemp = screen.getByRole('button', { name: t('chat.conversation_params.reset_temperature') })
    expect(resetTemp).toBeEnabled()
    await user.click(resetTemp)
    expect(onUpdateTopicSettings).toHaveBeenCalledWith(null)
  })

  it('preserves prior fields on back-to-back updates without prop refresh and rolls back on failure', async () => {
    const user = userEvent.setup()
    const onUpdateTopicSettings = vi.fn(async (_settings: TopicSettings | null) => {})
    const assistant = makeAssistant()
    const model = makeModel()

    render(
      <ConversationParametersPopover
        topicId="topic-1"
        topicSettings={undefined}
        assistant={assistant}
        model={model}
        onUpdateTopicSettings={onUpdateTopicSettings}
      />
    )

    await user.click(screen.getByRole('button', { name: t('chat.conversation_params.title') }))
    const promptInput = screen.getByRole('textbox', { name: t('chat.conversation_params.prompt') })
    await user.type(promptInput, 'Keep this prompt')

    // Clicking the stream switch blurs the textarea and toggles streaming back-to-back while prop stays undefined.
    const streamSwitch = screen.getByRole('switch', { name: t('chat.conversation_params.stream_output') })
    await user.click(streamSwitch)

    const tempSwitch = screen.getByRole('switch', { name: t('chat.conversation_params.temperature') })
    await user.click(tempSwitch)

    await waitFor(() => {
      expect(onUpdateTopicSettings).toHaveBeenCalledTimes(3)
    })
    expect(onUpdateTopicSettings).toHaveBeenNthCalledWith(1, { prompt: 'Keep this prompt' })
    expect(onUpdateTopicSettings).toHaveBeenNthCalledWith(2, {
      prompt: 'Keep this prompt',
      streamOutput: false
    })
    expect(onUpdateTopicSettings).toHaveBeenNthCalledWith(3, {
      prompt: 'Keep this prompt',
      streamOutput: false,
      enableTemperature: false,
      temperature: 0.7
    })

    // Rejected prompt commit preserves the draft and rolls back optimistic state.
    onUpdateTopicSettings.mockRejectedValueOnce(new Error('network error'))
    const updatedPromptInput = screen.getByRole('textbox', { name: t('chat.conversation_params.prompt') })
    await user.type(updatedPromptInput, ' retry')
    fireEvent.blur(updatedPromptInput)

    await waitFor(() => {
      expect(onUpdateTopicSettings).toHaveBeenCalledTimes(4)
    })
    expect(onUpdateTopicSettings).toHaveBeenNthCalledWith(4, {
      prompt: 'Keep this prompt retry',
      streamOutput: false,
      enableTemperature: false,
      temperature: 0.7
    })
    expect(screen.getByRole('textbox', { name: t('chat.conversation_params.prompt') })).toHaveValue(
      'Keep this prompt retry'
    )
    expect(screen.getByRole('button', { name: t('chat.conversation_params.title') })).toHaveAttribute(
      'data-has-overrides',
      'false'
    )
  })

  it('commits prompt edits after importing a preset on blur and before opening assistant editor', async () => {
    const user = userEvent.setup()
    const onUpdateTopicSettings = vi.fn(async (_settings: TopicSettings | null) => {})
    const assistant = makeAssistant()
    const model = makeModel()

    render(
      <ConversationParametersPopover
        topicId="topic-1"
        topicSettings={undefined}
        assistant={assistant}
        model={model}
        onUpdateTopicSettings={onUpdateTopicSettings}
      />
    )

    await user.click(screen.getByRole('button', { name: t('chat.conversation_params.title') }))
    await user.click(screen.getByRole('button', { name: t('chat.conversation_params.import_preset') }))
    await user.click(await screen.findByText('Concise Reviewer'))
    expect(onUpdateTopicSettings).toHaveBeenCalledWith({ prompt: 'Be concise and cite exact lines.' })

    const promptInput = screen.getByRole('textbox', { name: t('chat.conversation_params.prompt') })
    await user.click(promptInput)
    await user.type(promptInput, ' Extra note.')
    fireEvent.blur(promptInput)

    await waitFor(() => {
      expect(onUpdateTopicSettings).toHaveBeenCalledWith({
        prompt: 'Be concise and cite exact lines. Extra note.'
      })
    })

    await user.click(promptInput)
    await user.type(promptInput, ' Final.')
    await user.click(screen.getByRole('button', { name: t('chat.conversation_params.edit_assistant') }))

    await waitFor(() => {
      expect(onUpdateTopicSettings).toHaveBeenCalledWith({
        prompt: 'Be concise and cite exact lines. Extra note. Final.'
      })
    })
    expect(openResourceEditDialog).toHaveBeenCalledWith({ kind: 'assistant', id: assistant.id })
  })

  it('does not commit empty prompt override when typing and deleting back to empty in inherited state', async () => {
    const user = userEvent.setup()
    const onUpdateTopicSettings = vi.fn(async (_settings: TopicSettings | null) => {})
    const assistant = makeAssistant()
    const model = makeModel()

    render(
      <ConversationParametersPopover
        topicId="topic-1"
        topicSettings={undefined}
        assistant={assistant}
        model={model}
        onUpdateTopicSettings={onUpdateTopicSettings}
      />
    )

    const trigger = screen.getByRole('button', { name: t('chat.conversation_params.title') })
    await user.click(trigger)

    const promptInput = screen.getByRole('textbox', { name: t('chat.conversation_params.prompt') })
    await user.type(promptInput, 'temporary')
    await user.clear(promptInput)
    fireEvent.blur(promptInput)
    await user.click(trigger)

    expect(onUpdateTopicSettings).not.toHaveBeenCalled()
    expect(trigger).toHaveAttribute('data-has-overrides', 'false')
  })
})
