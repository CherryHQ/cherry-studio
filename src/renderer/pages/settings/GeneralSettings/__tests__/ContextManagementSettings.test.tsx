import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import type { DefaultModelSelectorProps } from '@renderer/components/DefaultModelSelector'
import { MIN_COMPRESS_THRESHOLD_PERCENT, MIN_TRUNCATE_THRESHOLD } from '@shared/data/types/contextSettings'
import { ENDPOINT_TYPE, type Model, MODEL_CAPABILITY } from '@shared/data/types/model'

const createModel = (overrides: Partial<Model> = {}): Model => ({
  id: 'custom::decisions',
  providerId: 'custom',
  apiModelId: 'decisions',
  name: 'Decisions 1.13',
  capabilities: [],
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false,
  ...overrides
})

const prefs = vi.hoisted(() => ({
  model: undefined as Model | undefined,
  modelLoading: false,
  state: {} as Record<string, unknown>,
  setters: {} as Record<string, ReturnType<typeof vi.fn>>
}))

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: (key: string) => {
    prefs.setters[key] ??= vi.fn()
    return [prefs.state[key], prefs.setters[key]]
  }
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof CherryStudioUi>()),
  Divider: () => <hr />,
  Switch: ({
    checked,
    onCheckedChange,
    'aria-label': ariaLabel
  }: {
    checked: boolean
    onCheckedChange: (checked: boolean) => void
    'aria-label'?: string
  }) => (
    <input
      type="checkbox"
      role="switch"
      aria-label={ariaLabel}
      checked={!!checked}
      onChange={(event) => onCheckedChange(event.currentTarget.checked)}
    />
  ),
  HelpTooltip: ({ content, ariaLabel }: { content: string; ariaLabel?: string }) => (
    <span aria-label={ariaLabel} data-tooltip-content={content} />
  )
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModelById: () => ({ model: prefs.model, isLoading: prefs.modelLoading })
}))
vi.mock('@renderer/hooks/useProvider', () => ({ useProviders: () => ({ providers: [] }) }))
vi.mock('@renderer/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'light' }) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/components/DefaultModelSelector', () => ({
  DefaultModelSelector: ({ model, placeholder, onSelect }: DefaultModelSelectorProps) => (
    <>
      <button type="button">{model?.name ?? placeholder}</button>
      <button type="button" onClick={() => onSelect(createModel())}>
        Select Decisions
      </button>
      <button type="button" onClick={() => onSelect(undefined)}>
        Clear selection
      </button>
    </>
  )
}))

import { ContextManagementSettings } from '../ContextManagementSettings'

const label = (suffix: string) => `settings.models.context_management.${suffix}`
const edit = async (user: ReturnType<typeof userEvent.setup>, name: string, value: string) => {
  const input = screen.getByRole('spinbutton', { name })
  await user.clear(input)
  if (value) await user.type(input, value)
  await user.tab()
}

describe('ContextManagementSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    prefs.model = undefined
    prefs.modelLoading = false
    prefs.state = {
      'chat.context_settings.enabled': true,
      'chat.context_settings.max_messages': null,
      'chat.context_settings.compress_window': null,
      'chat.context_settings.truncate_threshold': 50_000,
      'chat.context_settings.compress.enabled': true,
      'chat.context_settings.compress.model_id': null,
      'chat.context_settings.compress.threshold_percent': 80
    }
  })

  it('flags a saved compression model rejected by the runtime without clearing the preference', () => {
    prefs.state['chat.context_settings.compress.model_id'] = 'custom::decisions'
    prefs.model = createModel({ name: 'Decisions 1.13', supportsChat: false })
    const { rerender } = render(<ContextManagementSettings />)

    expect(screen.getByRole('button', { name: 'Decisions 1.13' })).toBeEnabled()
    expect(screen.getByRole('status')).toHaveTextContent(
      'settings.models.context_management.compress_model_unavailable'
    )
    expect(prefs.setters['chat.context_settings.compress.model_id']).not.toHaveBeenCalled()

    prefs.model = createModel({ name: 'Decisions 1.13', supportsChat: true })
    rerender(<ContextManagementSettings />)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('keeps the saved model and warns only while it is embedding-only', () => {
    prefs.state['chat.context_settings.compress.model_id'] = 'custom::mcv-embedding'
    prefs.model = createModel({
      id: 'custom::mcv-embedding',
      apiModelId: 'mcv-embedding',
      name: 'MCV Embedding Only',
      capabilities: [MODEL_CAPABILITY.EMBEDDING],
      endpointTypes: [ENDPOINT_TYPE.OPENAI_EMBEDDINGS]
    })
    const { rerender } = render(<ContextManagementSettings />)

    expect(screen.getByRole('button', { name: 'MCV Embedding Only' })).toBeEnabled()
    expect(screen.getByRole('status')).toHaveTextContent(
      'settings.models.context_management.compress_model_unavailable'
    )
    expect(prefs.setters['chat.context_settings.compress.model_id']).not.toHaveBeenCalled()

    prefs.model = { ...prefs.model, capabilities: [], endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] }
    rerender(<ContextManagementSettings />)

    expect(screen.getByRole('button', { name: 'MCV Embedding Only' })).toBeEnabled()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(prefs.setters['chat.context_settings.compress.model_id']).not.toHaveBeenCalled()
  })

  it('accepts a saved chat model without an explicit supportsChat flag', () => {
    prefs.state['chat.context_settings.compress.model_id'] = 'custom::decisions'
    prefs.model = createModel({ endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] })
    render(<ContextManagementSettings />)

    expect(screen.getByRole('button', { name: 'Decisions 1.13' })).toBeEnabled()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('writes the new compression model ID and clears it back to follow-current', async () => {
    const user = userEvent.setup()
    prefs.state['chat.context_settings.compress.model_id'] = 'custom::old'
    prefs.model = createModel({ id: 'custom::old', apiModelId: 'old', name: 'Old' })
    render(<ContextManagementSettings />)
    const setter = prefs.setters['chat.context_settings.compress.model_id']

    await user.click(screen.getByRole('button', { name: 'Select Decisions' }))
    expect(setter).toHaveBeenLastCalledWith('custom::decisions')
    await user.click(screen.getByRole('button', { name: 'Clear selection' }))
    expect(setter).toHaveBeenLastCalledWith(null)
  })

  it('flags a saved compression model that no longer exists instead of showing follow-current silently', () => {
    prefs.state['chat.context_settings.compress.model_id'] = 'custom::deleted'
    prefs.modelLoading = true
    const { rerender } = render(<ContextManagementSettings />)

    // No warning while the lookup is still in flight.
    expect(screen.queryByRole('status')).not.toBeInTheDocument()

    prefs.modelLoading = false
    rerender(<ContextManagementSettings />)
    expect(screen.getByRole('status')).toHaveTextContent(
      'settings.models.context_management.compress_model_unavailable'
    )
    expect(prefs.setters['chat.context_settings.compress.model_id']).not.toHaveBeenCalled()
  })

  it('does not warn when following the current model', () => {
    render(<ContextManagementSettings />)

    expect(
      screen.getByRole('button', { name: 'settings.models.context_management.compress_model_follow' })
    ).toBeEnabled()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('writes the message limit and clears it back to unlimited', () => {
    render(<ContextManagementSettings />)
    const input = screen.getByLabelText('settings.models.context_management.max_messages')
    expect(input).toHaveAttribute('placeholder', 'settings.models.context_management.max_messages_unlimited')

    fireEvent.change(input, { target: { value: '5' } })
    fireEvent.blur(input)
    expect(prefs.setters['chat.context_settings.max_messages']).toHaveBeenCalledWith(5)

    fireEvent.change(input, { target: { value: '' } })
    fireEvent.blur(input)
    expect(prefs.setters['chat.context_settings.max_messages']).toHaveBeenCalledWith(null)
  })

  it('writes the master switch preference', () => {
    prefs.state['chat.context_settings.enabled'] = false
    render(<ContextManagementSettings />)
    fireEvent.click(screen.getByRole('switch', { name: label('enabled') }))
    expect(prefs.setters['chat.context_settings.enabled']).toHaveBeenCalledWith(true)
  })

  it('floors the threshold and clamps it to the fs_read-safe minimum', () => {
    render(<ContextManagementSettings />)
    const input = screen.getByLabelText('settings.models.context_management.truncate_threshold')
    const setter = prefs.setters['chat.context_settings.truncate_threshold']

    fireEvent.change(input, { target: { value: '80000.7' } })
    fireEvent.blur(input)
    expect(setter).toHaveBeenLastCalledWith(80_000)

    // A negative is clamped up to the floor like any other below-floor value:
    // the threshold doubles as fs_read's per-call output cap, so anything lower
    // makes persisted output unreadable.
    fireEvent.change(input, { target: { value: '-5' } })
    fireEvent.blur(input)
    expect(setter).toHaveBeenLastCalledWith(MIN_TRUNCATE_THRESHOLD)

    // A below-floor value is not ignored but clamped. It doubles as fs_read's
    // per-call output cap, so anything lower makes persisted output unreadable.
    fireEvent.change(input, { target: { value: '1' } })
    fireEvent.blur(input)
    expect(setter).toHaveBeenLastCalledWith(MIN_TRUNCATE_THRESHOLD)
  })

  it('writes the compaction trigger and clamps it into range', () => {
    render(<ContextManagementSettings />)
    const input = screen.getByLabelText('settings.models.context_management.compress_threshold')
    const setter = prefs.setters['chat.context_settings.compress.threshold_percent']

    fireEvent.change(input, { target: { value: '60' } })
    fireEvent.blur(input)
    expect(setter).toHaveBeenLastCalledWith(60)

    // A trigger of 0 would fold on every step; 250 could never fire.
    fireEvent.change(input, { target: { value: '0' } })
    fireEvent.blur(input)
    expect(setter).toHaveBeenLastCalledWith(MIN_COMPRESS_THRESHOLD_PERCENT)

    fireEvent.change(input, { target: { value: '250' } })
    fireEvent.blur(input)
    expect(setter).toHaveBeenLastCalledWith(100)
  })

  it('hides the compaction trigger while compression is off', () => {
    prefs.state['chat.context_settings.compress.enabled'] = false
    render(<ContextManagementSettings />)
    expect(screen.queryByLabelText('settings.models.context_management.compress_threshold')).not.toBeInTheDocument()
  })

  it('enables a round window one above the message limit', async () => {
    const user = userEvent.setup()
    prefs.state['chat.context_settings.max_messages'] = 3
    render(<ContextManagementSettings />)

    await user.click(screen.getByRole('switch', { name: label('window_enabled') }))
    expect(prefs.setters['chat.context_settings.compress_window']).toHaveBeenLastCalledWith(4)
  })

  // Catches an invalid B being persisted; the round limit must exceed the message limit.
  it('rejects a round limit at or below the message limit and saves a valid one', async () => {
    const user = userEvent.setup()
    prefs.state['chat.context_settings.max_messages'] = 3
    prefs.state['chat.context_settings.compress_window'] = 4
    render(<ContextManagementSettings />)
    const setter = prefs.setters['chat.context_settings.compress_window']

    await edit(user, label('window_rounds'), '3')
    expect(setter).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent(label('window_invalid'))
    await edit(user, label('window_rounds'), '7')
    expect(setter).toHaveBeenLastCalledWith(7)
  })

  it('turns the round window off', async () => {
    const user = userEvent.setup()
    prefs.state['chat.context_settings.max_messages'] = 3
    prefs.state['chat.context_settings.compress_window'] = 4
    render(<ContextManagementSettings />)

    await user.click(screen.getByRole('switch', { name: label('window_enabled') }))
    expect(prefs.setters['chat.context_settings.compress_window']).toHaveBeenLastCalledWith(null)
  })

  // Catches fractional drafts being coerced and persisted over saved bounds.
  it('rejects a fractional round limit without coercing saved bounds', async () => {
    prefs.state['chat.context_settings.max_messages'] = 3
    prefs.state['chat.context_settings.compress_window'] = 6
    const user = userEvent.setup()
    render(<ContextManagementSettings />)
    await edit(user, label('window_rounds'), '7.5')
    expect(prefs.setters['chat.context_settings.compress_window']).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toBeInTheDocument()
  })

  it('requires a finite message limit before the round window can be enabled', async () => {
    const user = userEvent.setup()
    render(<ContextManagementSettings />)
    await user.click(screen.getByRole('switch', { name: label('window_enabled') }))
    expect(prefs.setters['chat.context_settings.compress_window']).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent(label('window_invalid'))
  })
})
