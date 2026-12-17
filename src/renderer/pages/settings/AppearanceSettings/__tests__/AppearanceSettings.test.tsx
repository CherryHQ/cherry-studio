import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { type MenuPresentationMode, ThemeMode } from '@shared/data/preference/preferenceTypes'
import { V1_CUSTOM_CSS_MARKER } from '@shared/utils/customCssMigration'

import AppearanceSettings, { confirmMenuPresentationModeChange } from '../AppearanceSettings'

const t = (key: string) => key

const mocks = vi.hoisted(() => ({ request: vi.fn() }))
const themeMocks = vi.hoisted(() => ({ setTheme: vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: mocks.request } }))

vi.mock('@cherrystudio/ui', async () => {
  const React = await import('react')
  const passthrough =
    (tag: string) =>
    ({ children, ...props }: { children?: React.ReactNode }) =>
      React.createElement(tag, props, children)

  const Button = ({ children, onPress, ...props }: any) =>
    React.createElement('button', { ...props, onClick: onPress ?? props.onClick }, children)

  const PopoverContext = React.createContext({
    open: false,
    onOpenChange: undefined as undefined | ((open: boolean) => void)
  })

  return {
    Button,
    CodeEditor: ({ value, ...props }: any) =>
      React.createElement('textarea', { ...props, value: value ?? '', readOnly: true }),
    Combobox: ({ options = [], popoverClassName, renderOption, value, ...props }: any) => {
      const cleanProps = { ...props }
      delete cleanProps.emptyText
      delete cleanProps.searchPlacement
      delete cleanProps.triggerStyle

      return React.createElement(
        'div',
        { 'data-popover-class-name': popoverClassName },
        React.createElement(
          'select',
          { ...cleanProps, value: value ?? '', readOnly: true },
          options.map((option: any) =>
            React.createElement('option', { key: option.value, value: option.value }, option.label)
          )
        ),
        renderOption
          ? React.createElement(
              'div',
              { 'data-testid': 'combobox-options' },
              options.map((option: any) => React.createElement('div', { key: option.value }, renderOption(option)))
            )
          : null
      )
    },
    CustomTag: passthrough('span'),
    Flex: passthrough('div'),
    HelpTooltip: ({ children }: { children?: React.ReactNode }) => React.createElement(React.Fragment, null, children),
    InfoTooltip: ({ children }: { children?: React.ReactNode }) => React.createElement(React.Fragment, null, children),
    Input: (props: any) => React.createElement('input', props),
    MenuItem: ({ active, icon, label, onClick, ...props }: any) => {
      const cleanProps = { ...props }
      delete cleanProps.labelClassName

      return React.createElement(
        'button',
        { ...cleanProps, 'aria-pressed': active, onClick, type: 'button' },
        icon,
        label
      )
    },
    MenuList: passthrough('div'),
    PageHeader: ({ title }: { title: string }) => React.createElement('h1', null, title),
    Popover: ({ children, open = false, onOpenChange }: any) =>
      React.createElement(PopoverContext.Provider, { value: { open, onOpenChange } }, children),
    PopoverContent: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
    PopoverTrigger: ({ children, asChild }: any) =>
      asChild && React.isValidElement(children) ? children : React.createElement('div', null, children),
    RowFlex: passthrough('div'),
    // Mirrors the real control's radiogroup/radio semantics so tests address it the way
    // assistive technology does, rather than through whatever DOM the mock happens to emit.
    SegmentedControl: ({ options = [], value, onValueChange, ...props }: any) =>
      React.createElement(
        'div',
        { 'aria-label': props['aria-label'], role: 'radiogroup' },
        options.map((option: any) =>
          React.createElement(
            'button',
            {
              'aria-checked': value === option.value,
              key: option.value,
              onClick: () => onValueChange?.(option.value),
              role: 'radio',
              type: 'button'
            },
            option.label
          )
        )
      ),
    Switch: ({ checked, onCheckedChange, ...props }: any) =>
      React.createElement('input', {
        ...props,
        checked: Boolean(checked),
        onChange: (event: React.ChangeEvent<HTMLInputElement>) => onCheckedChange?.(event.target.checked),
        type: 'checkbox'
      }),
    Tooltip: ({ children, className, classNames, content, title }: any) =>
      React.createElement(
        'div',
        {
          className: [className, classNames?.placeholder].filter(Boolean).join(' ') || undefined,
          ...(content || title ? { 'data-title': content || title } : {})
        },
        children
      )
  }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t
  })
}))

vi.mock('@renderer/hooks/useTheme', () => ({
  useTheme: () => ({
    settedTheme: 'light',
    setTheme: themeMocks.setTheme,
    theme: 'light'
  })
}))

vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({
    activeCmTheme: 'light'
  }),
  useCmTheme: () => 'light'
}))

vi.mock('@renderer/hooks/useUserTheme', () => ({
  default: () => ({
    setUserTheme: vi.fn(),
    userTheme: { colorPrimary: '#1677ff', userCodeFontFamily: '', userFontFamily: '' }
  })
}))

vi.mock('@renderer/hooks/useTimer', () => ({
  useTimer: () => ({
    setTimeoutTimer: vi.fn()
  })
}))

vi.mock('@renderer/components/chat/settings/ChatPreferenceSections', () => ({
  default: () => <div data-testid="chat-preference-sections" />
}))

vi.mock('@renderer/components/SettingsPrimitives', async () => {
  const React = await import('react')
  const passthrough =
    (tag: string) =>
    ({ children, ...props }: { children?: React.ReactNode }) =>
      React.createElement(tag, props, children)

  return {
    SettingDescription: passthrough('p'),
    SettingDivider: passthrough('hr'),
    SettingGroup: passthrough('section'),
    SettingRow: passthrough('div'),
    SettingRowTitle: passthrough('div'),
    SettingsContentBody: passthrough('main'),
    SettingsContentColumn: passthrough('main'),
    SettingsPageHeader: ({ title }: { title: React.ReactNode }) => React.createElement('h1', null, title),
    SettingTitle: passthrough('h2')
  }
})

vi.mock('@renderer/components/icons/ResetIcon', () => ({
  default: (props: any) => <span data-testid="reset-icon" {...props} />
}))

vi.mock('../components/ThemeColorPicker', () => ({
  default: ({ ariaLabel, value }: { ariaLabel?: string; value?: string }) => (
    <button aria-label={ariaLabel} type="button">
      {value ?? 'theme-color'}
    </button>
  )
}))
vi.mock('@renderer/utils/error', () => ({
  formatErrorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error))
}))

describe('AppearanceSettings menu presentation mode', () => {
  const setMenuPresentationMode = vi.fn<(mode: MenuPresentationMode) => Promise<void>>()
  const setTimeoutTimer = vi.fn<(key: string, callback: () => void, delay: number) => void>()

  beforeEach(() => {
    vi.clearAllMocks()
    setMenuPresentationMode.mockResolvedValue(undefined)
    // Confirm resolves true so the confirmed branch runs; a test that needs the decline
    // path overrides with mockResolvedValueOnce(false).
    vi.mocked(popup.confirm).mockImplementation(async () => true)
  })

  it('does nothing when the selected mode is already active', () => {
    void confirmMenuPresentationModeChange({
      currentMode: 'cherry',
      mode: 'cherry',
      setMenuPresentationMode,
      setTimeoutTimer,
      t
    })

    expect(popup.confirm).not.toHaveBeenCalled()
  })

  it('saves the selected mode and schedules relaunch after confirmation', async () => {
    await confirmMenuPresentationModeChange({
      currentMode: 'cherry',
      mode: 'native',
      setMenuPresentationMode,
      setTimeoutTimer,
      t
    })

    expect(popup.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'settings.general.common.menu.presentation_mode.restart.title',
        content: 'settings.general.common.menu.presentation_mode.restart.content',
        okText: 'common.confirm',
        cancelText: 'common.cancel',
        centered: true
      })
    )

    expect(setMenuPresentationMode).toHaveBeenCalledWith('native')
    expect(setTimeoutTimer).toHaveBeenCalledWith('handleMenuPresentationModeChange', expect.any(Function), 500)

    setTimeoutTimer.mock.calls[0][1]()
    expect(mocks.request).toHaveBeenCalledWith('app.relaunch')
  })

  it('surfaces save failures without scheduling relaunch', async () => {
    const error = new Error('save failed')
    setMenuPresentationMode.mockRejectedValue(error)

    await expect(
      confirmMenuPresentationModeChange({
        currentMode: 'cherry',
        mode: 'native',
        setMenuPresentationMode,
        setTimeoutTimer,
        t
      })
    ).rejects.toThrow('save failed')

    expect(toast.error).toHaveBeenCalledWith('save failed')
    expect(setTimeoutTimer).not.toHaveBeenCalled()
    expect(mocks.request).not.toHaveBeenCalledWith('app.relaunch')
  })
})

describe('AppearanceSettings selectors', () => {
  beforeEach(() => {
    MockUsePreferenceUtils.resetMocks()
    mocks.request.mockReset()
    themeMocks.setTheme.mockReset()
    mocks.request.mockImplementation((route: string) => {
      if (route === 'system.get_fonts') return Promise.resolve([])
      if (route === 'app.adjust_zoom') return Promise.resolve(1)
      return Promise.resolve(undefined)
    })
  })

  it('keeps the interface language picker out of appearance settings', () => {
    render(<AppearanceSettings />)

    expect(screen.queryByRole('combobox', { name: /中文|English/ })).not.toBeInTheDocument()
    expect(screen.queryByText('common.language')).not.toBeInTheDocument()
  })

  it('saves the gesture toggle independently of zoom buttons', async () => {
    const { rerender } = render(<AppearanceSettings />)
    const toggle = screen.getByRole('checkbox', { name: 'settings.zoom.wheel.label' })
    expect(toggle).toBeChecked()
    fireEvent.click(toggle)
    expect(MockUsePreferenceUtils.getPreferenceValue('app.wheel_zoom.enabled')).toBe(false)
    rerender(<AppearanceSettings />)
    expect(toggle).not.toBeChecked()

    for (const [button, delta, factor] of [
      ['zoom_in', 0.1, 1.1],
      ['reset', 0, 1],
      ['zoom_out', -0.1, 0.9]
    ] as const) {
      mocks.request.mockResolvedValueOnce(factor)
      fireEvent.click(screen.getByRole('button', { name: 'preview.' + button }))
      expect(mocks.request).toHaveBeenLastCalledWith('app.adjust_zoom', { delta, reset: button === 'reset' })
      expect(await screen.findByText(Math.round(factor * 100) + '%')).toBeInTheDocument()
    }

    fireEvent.click(toggle)
    expect(MockUsePreferenceUtils.getPreferenceValue('app.wheel_zoom.enabled')).toBe(true)
  })

  it('persists the selected theme', async () => {
    render(<AppearanceSettings />)

    await waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith('system.get_fonts')
    })

    const lightThemeButton = screen.getByRole('button', { name: 'settings.theme.light' })
    const lightThemePreview = lightThemeButton.firstElementChild
    const lightThemeLabel = lightThemePreview?.nextElementSibling

    expect(lightThemeButton).toHaveAttribute('aria-pressed', 'true')

    expect(lightThemeLabel).toHaveTextContent('settings.theme.light')
    expect(screen.getByRole('button', { name: 'settings.theme.dark' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'settings.theme.system' })).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(screen.getByRole('button', { name: 'settings.theme.dark' }))

    expect(themeMocks.setTheme).toHaveBeenCalledWith(ThemeMode.dark)
  })

  it('routes each list position row to its own module preference', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.position', 'left')
    MockUsePreferenceUtils.setPreferenceValue('agent.session.position', 'left')

    render(<AppearanceSettings />)

    const chatGroup = screen.getByRole('radiogroup', { name: 'settings.display.list_position.chat' })
    fireEvent.click(within(chatGroup).getByRole('radio', { name: 'settings.topic.position.right' }))

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('topic.tab.position')).toBe('right')
    })
    expect(MockUsePreferenceUtils.getPreferenceValue('agent.session.position')).toBe('left')

    const workGroup = screen.getByRole('radiogroup', { name: 'settings.display.list_position.work' })
    fireEvent.click(within(workGroup).getByRole('radio', { name: 'settings.topic.position.right' }))

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('agent.session.position')).toBe('right')
    })
  })

  it('shows migration guidance for marked v1 custom CSS', () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.custom_css', `${V1_CUSTOM_CSS_MARKER}\nbody { color: red; }`)

    render(<AppearanceSettings />)

    expect(screen.getByText('settings.display.custom.css.migration_notice')).toBeInTheDocument()
  })

  it('does not show migration guidance for unmarked custom CSS', () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.custom_css', 'body { color: red; }')

    render(<AppearanceSettings />)

    expect(screen.queryByText('settings.display.custom.css.migration_notice')).not.toBeInTheDocument()
  })
})
