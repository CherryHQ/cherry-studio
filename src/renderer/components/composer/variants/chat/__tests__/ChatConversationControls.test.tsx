import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { openResourceEditDialog } from '@renderer/components/resourceCatalog/dialogs/ResourceEditDialogEventHost'
import type { Model } from '@shared/data/types/model'

import { ChatConversationControls, ChatModelControl } from '../ChatConversationControls'

vi.mock('@renderer/components/cherryCloud/CherryCloudModelSelector', () => ({
  CherryCloudModelSelector: ({ trigger }: { trigger: React.ReactNode }) => trigger
}))

vi.mock('@renderer/components/resourceCatalog/dialogs/ResourceEditDialogEventHost', () => ({
  openResourceEditDialog: vi.fn()
}))

const renderControls = (
  props: {
    assistantEmoji?: string
    assistantAvatarSrc?: string
    iconOnly?: boolean
    showModelControl?: boolean
  } = {}
) =>
  render(
    <ChatConversationControls
      assistantId="assistant-1"
      assistantName="Translator"
      providers={[]}
      mentionedModels={[]}
      mentionedModelSelectorValue={[]}
      lockedMentionedModels={[]}
      mentionedModelMultiSelectMode={false}
      selectModelLabel="Select model"
      shouldAutoSelectCreatedAssistant={false}
      assistantTriggerAction="edit"
      side="bottom"
      onAssistantChange={vi.fn()}
      onModelSelect={vi.fn()}
      onMentionedModelsSelect={vi.fn()}
      onMentionedModelMultiSelectModeChange={vi.fn()}
      onMentionedModelSelectorRestore={vi.fn()}
      {...props}
    />
  )

describe('ChatConversationControls', () => {
  // An Assistant keeps its emoji after an image upload, so the header must not prefer the emoji.
  it("shows the Assistant's uploaded avatar instead of its emoji", () => {
    renderControls({ assistantEmoji: '📧', assistantAvatarSrc: 'file:///avatars/translator.webp' })

    const trigger = screen.getByRole('button', { name: /Translator/ })
    expect(trigger.querySelector('img')).toHaveAttribute('src', 'file:///avatars/translator.webp')
    expect(trigger).not.toHaveTextContent('📧')
  })

  it.each([false, true])('opens the assistant editor from the avatar with iconOnly=%s', async (iconOnly) => {
    const user = userEvent.setup()
    renderControls({ assistantAvatarSrc: 'file:///avatars/translator.webp', iconOnly })

    const trigger = screen.getByRole('button', { name: /Translator/ })
    await user.click(within(trigger).getByRole('presentation'))
    expect(openResourceEditDialog).toHaveBeenCalledWith({ kind: 'assistant', id: 'assistant-1' })
  })

  it('shows the emoji when the Assistant has no uploaded avatar', () => {
    renderControls({ assistantEmoji: '📧' })

    const trigger = screen.getByRole('button', { name: /Translator/ })
    expect(trigger.querySelector('img')).toBeNull()
    expect(trigger).toHaveTextContent('📧')
  })

  it('omits the model trigger when showModelControl is false', () => {
    renderControls({ showModelControl: false })

    expect(screen.getByRole('button', { name: /Translator/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Select model' })).not.toBeInTheDocument()
  })

  function renderSpeedControls(locked: boolean, onReasoningEffortChange = vi.fn()) {
    const model: Model = {
      id: 'openai::gpt-5',
      providerId: 'openai',
      apiModelId: 'gpt-5',
      name: 'GPT-5',
      capabilities: ['reasoning'],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false,
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'high'] }],
        selectableEfforts: ['low', 'high']
      }
    }

    return render(
      <ChatModelControl
        model={model}
        providers={[]}
        mentionedModels={[]}
        mentionedModelSelectorValue={[]}
        lockedMentionedModels={locked ? [{ ...model, id: 'aihubmix::gpt-5', providerId: 'aihubmix' }] : []}
        mentionedModelMultiSelectMode={false}
        useMentionedModelSelector={false}
        selectModelLabel="Select model"
        side="top"
        compact
        speedControl={{
          model,
          reasoningEffort: 'low',
          onReasoningEffortChange
        }}
        onModelSelect={vi.fn()}
        onMentionedModelsSelect={vi.fn()}
        onMentionedModelMultiSelectModeChange={vi.fn()}
        onMentionedModelSelectorRestore={vi.fn()}
      />
    )
  }

  it('locks a single original model and hides speed controls outside the mentioned model selector', () => {
    renderSpeedControls(true)
    expect(screen.queryByTestId('model-speed-trigger')).not.toBeInTheDocument()

    const trigger = screen.getByRole('button')
    expect(trigger).toBeDisabled()
    expect(trigger).toHaveTextContent('GPT-5 | AiHubMix')
  })

  it('renders a separate compact speed trigger beside the model button and updates effort via its menu', async () => {
    const user = userEvent.setup()
    const onReasoningEffortChange = vi.fn()
    renderSpeedControls(false, onReasoningEffortChange)

    expect(screen.getByRole('button', { name: /GPT-5/ })).toBeInTheDocument()
    const speedTrigger = screen.getByTestId('model-speed-trigger')
    expect(speedTrigger).toBeInTheDocument()

    await user.click(speedTrigger)
    await user.click(screen.getByRole('radio', { name: /high|高/i }))
    expect(onReasoningEffortChange).toHaveBeenCalledWith('high')
  })
})
