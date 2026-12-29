import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { PropsWithChildren, ReactNode } from 'react'
import { createContext, use } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'

import ChatPreferenceSections from '../ChatPreferenceSections'

const mocks = vi.hoisted(() => ({
  loadThemeNames: vi.fn(async () => ['auto', 'github']),
  loadCmThemeNames: vi.fn(async () => ['auto', 'githubDark']),
  setPreference: vi.fn(),
  preferenceValues: {
    'chat.message.style': 'plain',
    'chat.message.font_size': 14,
    'chat.input.send_message_shortcut': 'Enter',
    'chat.message.font': 'system',
    'chat.message.confirm_delete': true,
    'chat.message.navigation_mode': 'none',
    'chat.narrow_mode': true,
    'chat.narrow_mode.resizable': false,
    'chat.message.thought.auto_collapse': true,
    'chat.message.keep_intermediate_text': false,
    'chat.message.expand_live_process': false,
    'chat.message.user_content.default_expanded': false,
    'chat.message.multi_model.style': 'horizontal',
    'chat.message.math.single_dollar': true,
    'chat.input.show_estimated_tokens': false,
    'chat.input.paste_long_text_as_file': false,
    'chat.input.paste_long_text_threshold': 1500,
    'chat.message.render_as_markdown': false,
    'chat.message.show_outline': false,
    'chat.message.show_header': true,
    'chat.message.scroll_to_bottom_on_send': true,
    'chat.code.show_line_numbers': false,
    'chat.code.collapsible': false,
    'chat.code.wrappable': false,
    'chat.code.image_tools': false,
    'chat.code.editor.enabled': false,
    'chat.code.editor.theme_light': 'auto',
    'chat.code.editor.theme_dark': 'auto',
    'chat.code.editor.highlight_active_line': false,
    'chat.code.editor.fold_gutter': false,
    'chat.code.editor.autocompletion': true,
    'chat.code.editor.keymap': false,
    'chat.code.viewer.theme_light': 'auto',
    'chat.code.viewer.theme_dark': 'auto',
    'chat.code.execution.enabled': false,
    'chat.code.execution.timeout_minutes': 1,
    'chat.code.fancy_block': true,
    'chat.task.confirm_enabled': true,
    'chat.task.auto_multi_step_enabled': true,
    'chat.task.show_call_details': true,
    'chat.task.token_budget': 0
  } as Record<string, unknown>
}))

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: (key: string) => [
    mocks.preferenceValues[key],
    (value: unknown) => {
      mocks.preferenceValues[key] = value
      mocks.setPreference(key, value)
    }
  ],
  useMultiplePreferences: (schema: Record<string, string>) => [
    Object.fromEntries(Object.entries(schema).map(([field, key]) => [field, mocks.preferenceValues[key]])),
    vi.fn()
  ]
}))

vi.mock('../MessageStylePreview', () => ({ default: () => null }))

vi.mock('@renderer/hooks/useTheme', () => ({
  useTheme: () => ({ theme: 'light' })
}))

vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyleThemeCatalog: () => ({
    loadThemeNames: mocks.loadThemeNames,
    themeNames: ['auto', 'github'],
    loadCmThemeNames: mocks.loadCmThemeNames,
    cmThemeNames: ['auto', 'githubDark']
  })
}))

vi.mock('@cherrystudio/ui/lib/utils', () => ({
  cn: (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(' ')
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const { InputNumber, SegmentedControl } = await importOriginal<typeof CherryStudioUi>()
  type SelectProps = { value?: string; onValueChange?: (value: string) => void }
  const SelectContext = createContext<SelectProps>({})

  return {
    CustomTag: ({ children }: PropsWithChildren) => <span>{children}</span>,
    Divider: ({ className }: { className?: string }) => <hr className={className} />,
    InputNumber,
    SegmentedControl,
    Flex: ({ children, className }: PropsWithChildren<{ className?: string }>) => (
      <div className={className}>{children}</div>
    ),
    Select: ({ children, value, onValueChange }: PropsWithChildren<SelectProps>) => (
      <SelectContext value={{ value, onValueChange }}>{children}</SelectContext>
    ),
    SelectContent: ({ children }: PropsWithChildren) => <div>{children}</div>,
    SelectItem: ({ children, value }: PropsWithChildren<{ value: string }>) => {
      const { onValueChange } = use(SelectContext)
      return (
        <button type="button" data-value={value} onClick={() => onValueChange?.(value)}>
          {children}
        </button>
      )
    },
    SelectTrigger: ({
      children,
      disabled,
      'aria-label': ariaLabel
    }: PropsWithChildren<{ disabled?: boolean; 'aria-label'?: string }>) => {
      const { value } = use(SelectContext)
      return (
        <button type="button" disabled={disabled} aria-label={ariaLabel} data-value={value}>
          {children}
        </button>
      )
    },
    SelectValue: ({ placeholder }: { placeholder?: ReactNode }) => <span>{placeholder}</span>,
    Slider: ({ value }: { value: number[] }) => <div data-testid="slider" data-value={value.join(',')} />,
    Switch: ({
      'aria-label': ariaLabel,
      checked,
      disabled,
      onCheckedChange
    }: {
      'aria-label'?: string
      checked?: boolean
      disabled?: boolean
      onCheckedChange?: (checked: boolean) => void
    }) => (
      <button
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        data-checked={String(Boolean(checked))}
        onClick={() => onCheckedChange?.(!checked)}
      />
    ),
    Tooltip: ({ children }: PropsWithChildren) => <>{children}</>
  }
})

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key })
}))

describe('ChatPreferenceSections', () => {
  beforeEach(() => {
    mocks.preferenceValues['chat.input.context_usage_format'] = getDefaultValue('chat.input.context_usage_format')
    mocks.preferenceValues['chat.message.scroll_to_bottom_on_send'] = true
    mocks.preferenceValues['chat.message.font_size'] = 14
    mocks.preferenceValues['chat.message.style'] = 'plain'
    mocks.preferenceValues['chat.message.show_header'] = true
    mocks.preferenceValues['chat.narrow_mode'] = true
    mocks.preferenceValues['chat.narrow_mode.resizable'] = false
    mocks.preferenceValues['chat.message.user_content.default_expanded'] = false
    mocks.preferenceValues['chat.input.paste_long_text_threshold'] = 1500
    mocks.preferenceValues['chat.message.keep_intermediate_text'] = false
    mocks.preferenceValues['chat.message.expand_live_process'] = false
    mocks.preferenceValues['chat.code.fancy_block'] = true
    mocks.preferenceValues['chat.code.html_artifact.default_view'] = getDefaultValue(
      'chat.code.html_artifact.default_view'
    )
    mocks.preferenceValues['chat.task.confirm_enabled'] = true
    mocks.preferenceValues['chat.task.auto_multi_step_enabled'] = true
    mocks.preferenceValues['chat.task.show_call_details'] = true
    mocks.preferenceValues['chat.task.token_budget'] = 0
    mocks.loadThemeNames.mockClear()
    mocks.setPreference.mockClear()
  })

  it('separates each group heading and final setting from the rest of the page', () => {
    render(<ChatPreferenceSections />)

    const headings = screen.getAllByRole('heading', { level: 2 })
    for (const heading of headings) {
      expect(heading.nextElementSibling).toHaveAttribute('role', 'separator')
      expect(heading.parentElement?.lastElementChild).toHaveAttribute('role', 'separator')
    }
  })

  it('labels the auto code themes as the Cherry default while keeping the stored value', () => {
    render(<ChatPreferenceSections />)

    const autoItems = screen.getAllByText('chat.settings.code_theme.cherry_default')
    expect(autoItems.map((item) => item.getAttribute('data-value'))).toEqual(['auto', 'auto'])
    expect(screen.queryByText('auto')).toBeNull()
  })

  it('offers all history recall policies in a searchable row independently of send shortcuts', () => {
    render(<ChatPreferenceSections />)
    const title = screen.getByText('settings.messages.input.history_recall')
    expect(title.closest('[id]')).toHaveAttribute('id', 'setting-appearance-history-recall')
    expect(screen.getByText('settings.messages.input.history_recall_arrow')).toHaveAttribute('data-value', 'arrow')
    expect(screen.getByText('settings.messages.input.history_recall_ctrl_arrow')).toHaveAttribute(
      'data-value',
      'ctrl_arrow'
    )
    expect(screen.getByText('settings.messages.input.history_recall_off')).toHaveAttribute('data-value', 'off')
  })

  it('retains the HTML view after remount and disables it when fancy blocks are off', async () => {
    const user = userEvent.setup()
    const name = 'chat.settings.html_artifact_default_view.label'
    const view = render(<ChatPreferenceSections />)
    expect(screen.getByRole('button', { name })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'html_artifacts.code' }))
    expect(mocks.setPreference).toHaveBeenCalledWith('chat.code.html_artifact.default_view', 'code')
    view.unmount()
    mocks.preferenceValues['chat.code.fancy_block'] = false
    render(<ChatPreferenceSections />)
    expect(screen.getByRole('button', { name })).toHaveAttribute('data-value', 'code')
    expect(screen.getByRole('button', { name })).toBeDisabled()
  })

  it('defaults to compact context usage and reads the saved exact format after remounting', async () => {
    const user = userEvent.setup()
    const view = render(<ChatPreferenceSections />)
    const name = 'settings.messages.input.context_usage_format.label'

    expect(screen.getByRole('button', { name })).toHaveAttribute('data-value', 'compact')
    await user.click(screen.getByRole('button', { name: 'settings.messages.input.context_usage_format.exact' }))
    expect(mocks.setPreference).toHaveBeenCalledWith('chat.input.context_usage_format', 'exact')

    view.unmount()
    render(<ChatPreferenceSections />)
    expect(screen.getByRole('button', { name })).toHaveAttribute('data-value', 'exact')
  })

  it('hides the long paste threshold until the paste-as-file toggle is enabled', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<ChatPreferenceSections />)

    const toggle = screen.getByRole('button', { name: 'settings.messages.input.paste_long_text_as_file' })
    expect(toggle).toHaveAttribute('data-checked', 'false')
    expect(screen.queryByText('settings.messages.input.paste_long_text_threshold')).toBeNull()

    await user.click(toggle)

    expect(mocks.setPreference).toHaveBeenCalledWith('chat.input.paste_long_text_as_file', true)
    rerender(<ChatPreferenceSections />)

    expect(
      screen.getByRole('spinbutton', {
        name: 'settings.messages.input.paste_long_text_threshold'
      })
    ).toBeInTheDocument()
  })

  it('saves default user-message expansion independently from thinking auto-collapse', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<ChatPreferenceSections />)
    const name = 'settings.messages.user_content.default_expanded.label'
    expect(screen.getByRole('button', { name })).toHaveAttribute('data-checked', 'false')

    await user.click(screen.getByRole('button', { name }))
    expect(mocks.setPreference).toHaveBeenCalledWith('chat.message.user_content.default_expanded', true)
    expect(mocks.preferenceValues['chat.message.thought.auto_collapse']).toBe(true)
    rerender(<ChatPreferenceSections />)
    expect(screen.getByRole('button', { name })).toHaveAttribute('data-checked', 'true')

    await user.click(screen.getByRole('button', { name }))
    expect(mocks.setPreference).toHaveBeenCalledWith('chat.message.user_content.default_expanded', false)
  })

  it('saves the send-scroll choice and reads it again after remounting', async () => {
    const user = userEvent.setup()
    const view = render(<ChatPreferenceSections />)
    const name = 'settings.messages.scroll_to_bottom_on_send.label'
    expect(screen.getByRole('button', { name })).toHaveAttribute('data-checked', 'true')
    await user.click(screen.getByRole('button', { name }))
    expect(mocks.setPreference).toHaveBeenLastCalledWith('chat.message.scroll_to_bottom_on_send', false)
    view.unmount()
    const remounted = render(<ChatPreferenceSections />)
    expect(screen.getByRole('button', { name })).toHaveAttribute('data-checked', 'false')
    await user.click(screen.getByRole('button', { name }))
    expect(mocks.setPreference).toHaveBeenLastCalledWith('chat.message.scroll_to_bottom_on_send', true)
    remounted.unmount()
    render(<ChatPreferenceSections />)
    expect(screen.getByRole('button', { name })).toHaveAttribute('data-checked', 'true')
  })

  it('lets the user update the long paste threshold through the real number field', async () => {
    const user = userEvent.setup()
    mocks.preferenceValues['chat.input.paste_long_text_as_file'] = true
    render(<ChatPreferenceSections />)

    const thresholdInput = screen.getByRole('spinbutton', {
      name: 'settings.messages.input.paste_long_text_threshold'
    })

    await user.clear(thresholdInput)
    await user.type(thresholdInput, '2400')
    await user.tab()

    expect(mocks.setPreference).toHaveBeenCalledWith('chat.input.paste_long_text_threshold', 2400)
  })

  it('renders wide layout mode off by default and enables it by disabling narrow mode', () => {
    render(<ChatPreferenceSections />)

    const wideModeSwitch = screen.getByRole('button', { name: 'settings.messages.wide_mode' })

    fireEvent.click(wideModeSwitch)

    expect(mocks.setPreference).toHaveBeenCalledWith('chat.narrow_mode', false)
  })

  it('keeps the narrow-width drag toggle visible but disables it in wide mode', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<ChatPreferenceSections />)

    const resizeSwitch = screen.getByRole('button', { name: 'settings.messages.narrow_mode_resizable.label' })
    expect(resizeSwitch).toHaveAttribute('data-checked', 'false')

    await user.click(resizeSwitch)
    expect(mocks.setPreference).toHaveBeenCalledWith('chat.narrow_mode.resizable', true)

    mocks.preferenceValues['chat.narrow_mode'] = false
    rerender(<ChatPreferenceSections />)
    expect(resizeSwitch).toBeDisabled()
    expect(resizeSwitch).toHaveAttribute('data-checked', 'true')
  })

  it('lets the user enable intermediate assistant text from message settings', async () => {
    const user = userEvent.setup()
    render(<ChatPreferenceSections />)

    const toggle = screen.getByRole('button', { name: 'settings.messages.keep_intermediate_text.label' })
    expect(toggle).toHaveAttribute('data-checked', 'false')
    await user.click(toggle)

    expect(mocks.setPreference).toHaveBeenCalledWith('chat.message.keep_intermediate_text', true)
  })

  it('lets the user toggle expanding live process steps from message settings', async () => {
    const user = userEvent.setup()
    render(<ChatPreferenceSections />)

    const toggle = screen.getByRole('button', { name: 'settings.messages.expand_live_process.label' })
    expect(toggle).toHaveAttribute('data-checked', 'false')
    await user.click(toggle)

    expect(mocks.setPreference).toHaveBeenCalledWith('chat.message.expand_live_process', true)
  })

  it('lets the user hide message headers only in bubble style and keeps the choice', async () => {
    const user = userEvent.setup()
    mocks.preferenceValues['chat.message.style'] = 'bubble'
    const { rerender } = render(<ChatPreferenceSections />)

    const toggle = screen.getByRole('button', { name: 'settings.messages.show_header.label' })
    expect(toggle).toHaveAttribute('data-checked', 'true')
    await user.click(toggle)
    expect(mocks.setPreference).toHaveBeenCalledWith('chat.message.show_header', false)

    await user.click(screen.getByRole('radio', { name: 'message.message.style.plain' }))
    expect(mocks.setPreference).toHaveBeenCalledWith('chat.message.style', 'plain')
    rerender(<ChatPreferenceSections />)
    expect(toggle).toBeDisabled()
    expect(toggle).toHaveAttribute('data-checked', 'false')
  })

  it('syncs the font-size slider draft when the preference changes externally', async () => {
    const { rerender } = render(<ChatPreferenceSections />)

    expect(screen.getByTestId('slider')).toHaveAttribute('data-value', '14')

    mocks.preferenceValues['chat.message.font_size'] = 18
    rerender(<ChatPreferenceSections />)

    await waitFor(() => {
      expect(screen.getByTestId('slider')).toHaveAttribute('data-value', '18')
    })
  })

  it('saves the task confirm choice and reads it again after remounting', async () => {
    const user = userEvent.setup()
    const view = render(<ChatPreferenceSections />)
    const name = 'settings.messages.task.confirm_enabled.label'
    expect(screen.getByRole('button', { name })).toHaveAttribute('data-checked', 'true')
    await user.click(screen.getByRole('button', { name }))
    expect(mocks.setPreference).toHaveBeenLastCalledWith('chat.task.confirm_enabled', false)
    view.unmount()
    render(<ChatPreferenceSections />)
    expect(screen.getByRole('button', { name })).toHaveAttribute('data-checked', 'false')
  })

  it('lets the user update the task token budget through the real number field', async () => {
    const user = userEvent.setup()
    render(<ChatPreferenceSections />)

    const budgetInput = screen.getByRole('spinbutton', { name: 'settings.messages.task.token_budget.label' })

    await user.clear(budgetInput)
    await user.type(budgetInput, '50000')
    await user.tab()

    expect(mocks.setPreference).toHaveBeenCalledWith('chat.task.token_budget', 50000)
  })

  it('clamps the task token budget into the supported range', async () => {
    const user = userEvent.setup()
    render(<ChatPreferenceSections />)

    const budgetInput = screen.getByRole('spinbutton', { name: 'settings.messages.task.token_budget.label' })

    await user.clear(budgetInput)
    await user.type(budgetInput, '5')
    await user.tab()

    expect(mocks.setPreference).toHaveBeenCalledWith('chat.task.token_budget', 1000)
  })
})
