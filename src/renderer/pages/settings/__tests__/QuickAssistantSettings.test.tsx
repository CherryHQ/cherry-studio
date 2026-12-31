import '@testing-library/jest-dom/vitest'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import type { Model } from '@shared/data/types/model'

import QuickAssistantSettings from '../QuickAssistantSettings'

const assistantState = vi.hoisted(() => ({
  assistants: [
    { id: 'assistant-1', name: 'Assistant 1', type: 'pi-durable' as const },
    { id: 'assistant-2', name: 'Assistant 2', type: 'pi-durable' as const }
  ],
  hasLoaded: true
}))
const modelState = vi.hoisted(() => ({ defaultModel: undefined as Model | undefined }))
const navigateMock = vi.hoisted(() => vi.fn())
const defaultModelFixture = {
  id: 'openai::gpt-4o',
  providerId: 'openai',
  apiModelId: 'gpt-4o',
  name: 'GPT-4o',
  capabilities: [],
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false
} satisfies Model

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof CherryStudioUi>()
  const React = await import('react')
  type PopoverContextValue = { open: boolean; onOpenChange: (open: boolean) => void }
  const PopoverContext = React.createContext<PopoverContextValue>({ open: false, onOpenChange: () => {} })
  const passthrough =
    (tag: string) =>
    ({ children, ...props }: React.HTMLAttributes<HTMLElement>) =>
      React.createElement(tag, props, children)

  return {
    ...actual,
    Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
      React.createElement('button', { type: 'button', ...props }, children),
    Command: passthrough('div'),
    CommandEmpty: passthrough('div'),
    CommandGroup: passthrough('div'),
    CommandInput: (props: React.InputHTMLAttributes<HTMLInputElement>) => React.createElement('input', props),
    CommandItem: ({
      children,
      onSelect
    }: React.PropsWithChildren<{ keywords?: string[]; onSelect?: () => void; value?: string }>) =>
      React.createElement('button', { onClick: onSelect, type: 'button' }, children),
    CommandList: passthrough('div'),
    Divider: passthrough('hr'),
    InfoTooltip: ({ content }: { content: string }) =>
      React.createElement('button', { 'aria-label': content, type: 'button' }),
    Popover: ({
      children,
      open,
      onOpenChange
    }: React.PropsWithChildren<{ open: boolean; onOpenChange: (open: boolean) => void }>) =>
      React.createElement(PopoverContext.Provider, { value: { open, onOpenChange } }, children),
    PopoverContent: ({ children }: React.PropsWithChildren) => {
      const { open } = React.use(PopoverContext)
      return open ? React.createElement('div', { 'data-testid': 'assistant-popover' }, children) : null
    },
    PopoverTrigger: ({ children }: React.PropsWithChildren) => {
      const { open, onOpenChange } = React.use(PopoverContext)
      return React.createElement('div', { onClick: () => onOpenChange(!open) }, children)
    },
    RowFlex: passthrough('div'),
    SegmentedControl: ({
      'aria-label': ariaLabel,
      disabled,
      options,
      value,
      onValueChange
    }: {
      'aria-label'?: string
      disabled?: boolean
      options: Array<{ disabled?: boolean; label: string; value: string }>
      value: string
      onValueChange?: (value: string) => void
    }) =>
      React.createElement(
        'div',
        { 'aria-label': ariaLabel, role: 'radiogroup' },
        options.map((option) =>
          React.createElement(
            'button',
            {
              'aria-checked': value === option.value,
              disabled: disabled || option.disabled,
              key: option.value,
              onClick: () => option.value !== value && onValueChange?.(option.value),
              role: 'radio',
              type: 'button'
            },
            option.label
          )
        )
      ),
    Switch: ({ checked, disabled, 'aria-label': ariaLabel }: React.ComponentProps<typeof actual.Switch>) =>
      React.createElement('input', { 'aria-label': ariaLabel, checked, disabled, readOnly: true, type: 'checkbox' })
  }
})

vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgents: () => ({
    agents: assistantState.assistants,
    isLoading: !assistantState.hasLoaded
  })
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useDefaultModel: () => modelState
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigateMock
}))

vi.mock('@renderer/hooks/useTheme', () => ({
  useTheme: () => ({ theme: 'light' })
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: vi.fn() }
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { info: vi.fn() }
}))

vi.mock('@renderer/components/Avatar/ModelAvatar', () => ({
  default: () => null
}))

vi.mock('@renderer/components/quickAssistant/home/QuickAssistantView', () => ({
  default: () => <div data-testid="quick-assistant-preview" />
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

describe('QuickAssistantSettings', () => {
  beforeEach(() => {
    MockUsePreferenceUtils.resetMocks()
    MockUsePreferenceUtils.setPreferenceValue('feature.quick_assistant.enabled', true)
    assistantState.assistants = [
      { id: 'assistant-1', name: 'Assistant 1', type: 'pi-durable' },
      { id: 'assistant-2', name: 'Assistant 2', type: 'pi-durable' }
    ]
    assistantState.hasLoaded = true
    modelState.defaultModel = undefined
    navigateMock.mockClear()
  })

  it('keeps saved options visible and disables their controls when Quick Assistant is off', () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.quick_assistant.enabled', false)
    MockUsePreferenceUtils.setPreferenceValue('feature.quick_assistant.read_clipboard_at_startup', true)
    render(<QuickAssistantSettings />)

    const clipboard = screen.getByRole('checkbox', { name: 'settings.quickAssistant.read_clipboard_at_startup' })
    expect(clipboard).toBeChecked()
    expect(clipboard).toBeDisabled()
    expect(screen.getByRole('radio', { name: 'settings.models.use_model' })).toBeDisabled()
    expect(screen.queryByTestId('quick-assistant-preview')).not.toBeInTheDocument()
  })

  it('opens the default model setting', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('feature.quick_assistant.assistant_id', '')
    modelState.defaultModel = defaultModelFixture

    render(<QuickAssistantSettings />)
    const modelRow = screen.getByRole('group', { name: 'settings.models.default_assistant_model' })

    await user.click(within(modelRow).getByRole('button', { name: 'navigate.model_settings' }))

    expect(navigateMock).toHaveBeenCalledWith({ to: '/settings/model', search: { focus: 'default' } })
  })

  it('clears the selected quick assistant after that assistant is deleted', async () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.quick_assistant.assistant_id', 'assistant-1')
    const { rerender } = render(<QuickAssistantSettings />)

    expect(screen.getByRole('radio', { name: 'settings.models.use_assistant' })).toHaveAttribute('aria-checked', 'true')

    assistantState.assistants = [{ id: 'assistant-2', name: 'Assistant 2', type: 'pi-durable' }]
    rerender(<QuickAssistantSettings />)

    expect(screen.getByRole('radio', { name: 'settings.models.use_model' })).toHaveAttribute('aria-checked', 'true')
    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.quick_assistant.assistant_id')).toBe('')
    })

    rerender(<QuickAssistantSettings />)
    fireEvent.click(screen.getByRole('radio', { name: 'settings.models.use_assistant' }))

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.quick_assistant.assistant_id')).toBe('assistant-2')
    })
  })

  it('keeps a saved assistant selection while the assistant list is still loading', () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.quick_assistant.assistant_id', 'assistant-1')
    assistantState.assistants = []
    assistantState.hasLoaded = false

    render(<QuickAssistantSettings />)

    expect(screen.getByRole('radio', { name: 'settings.models.use_assistant' })).toHaveAttribute('aria-checked', 'true')
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.quick_assistant.assistant_id')).toBe('assistant-1')
  })

  it('updates the selected assistant and closes the selector', async () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.quick_assistant.assistant_id', 'assistant-1')
    render(<QuickAssistantSettings />)

    fireEvent.click(screen.getByRole('button', { expanded: false }))
    expect(screen.getByTestId('assistant-popover')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Assistant 2' }))

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.quick_assistant.assistant_id')).toBe('assistant-2')
    })
    expect(screen.queryByTestId('assistant-popover')).not.toBeInTheDocument()
  })

  it('excludes local CLI agents from the quick assistant selector', () => {
    assistantState.assistants = [
      { id: 'assistant-1', name: 'Assistant 1', type: 'pi-durable' },
      { id: 'local-1', name: 'Claude CLI', type: 'local' as 'pi-durable' }
    ]
    MockUsePreferenceUtils.setPreferenceValue('feature.quick_assistant.assistant_id', 'assistant-1')
    render(<QuickAssistantSettings />)

    fireEvent.click(screen.getByRole('button', { expanded: false }))
    const popover = screen.getByTestId('assistant-popover')
    expect(within(popover).getByRole('button', { name: /Assistant 1/ })).toBeInTheDocument()
    expect(within(popover).queryByRole('button', { name: /Claude CLI/ })).not.toBeInTheDocument()
  })
})
