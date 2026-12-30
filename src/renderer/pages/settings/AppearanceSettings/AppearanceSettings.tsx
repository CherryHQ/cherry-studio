import { Minus, Monitor, Moon, Plus, Sun } from 'lucide-react'
import type React from 'react'
import { type Dispatch, type FC, type SetStateAction, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Combobox,
  type ComboboxOption,
  HelpTooltip,
  InputNumber,
  SegmentedControl,
  Switch,
  Tooltip
} from '@cherrystudio/ui'
import { useMultiplePreferences, usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import ChatPreferenceSections from '@renderer/components/chat/settings/ChatPreferenceSections'
import ResetIcon from '@renderer/components/icons/ResetIcon'
import { LazyCodeEditor } from '@renderer/components/LazyCodeEditor'
import {
  SettingDescription,
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { useTextOverflow } from '@renderer/hooks/useTextOverflow'
import { useTheme } from '@renderer/hooks/useTheme'
import { useTimer } from '@renderer/hooks/useTimer'
import useUserTheme from '@renderer/hooks/useUserTheme'
import { ipcApi } from '@renderer/ipc'
import {
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsFlatFieldClassName,
  settingsFlatGroupClassName
} from '@renderer/pages/settings/settingsStyles'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { formatErrorMessage } from '@renderer/utils/error'
import { isLinux, isMac } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'
import type { MenuPresentationMode, TopicTabPosition } from '@shared/data/preference/preferenceTypes'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'
import { hasV1CustomCssMarker } from '@shared/utils/customCssMigration'

import ThemeColorPicker from './components/ThemeColorPicker'

const DEFAULT_COLOR_PRIMARY = '#00b96b'
const DEFAULT_ZOOM_FACTOR = 1
const THEME_COLOR_PRESETS = [
  DEFAULT_COLOR_PRIMARY,
  '#EF4444', // Red
  '#F59E0B', // Amber
  '#3B82F6', // Blue
  '#8B5CF6' // Purple
]

type TFunction = (key: string) => string
type MenuPresentationModeChangeOptions = {
  currentMode: MenuPresentationMode
  mode: MenuPresentationMode
  setMenuPresentationMode: (mode: MenuPresentationMode) => Promise<unknown> | unknown
  setTimeoutTimer: (key: string, callback: () => void, delay: number) => void
  t: TFunction
}

type ThemePreviewOption = {
  icon: typeof Sun
  label: string
  value: ThemeMode
}

const defaultFontPreviewFamily = 'Ubuntu, -apple-system, system-ui, Arial, sans-serif'
const fontComboboxClassName = 'h-8 rounded-md border-border bg-transparent pl-3 pr-8 text-sm dark:bg-input/30'
const logger = loggerService.withContext('AppearanceSettings')

function FontOption({ option }: { option: ComboboxOption }) {
  const [labelRef, labelOverflows] = useTextOverflow<HTMLDivElement>(option.label)
  return (
    <Tooltip title={option.label} placement="left" delay={500} isOpen={labelOverflows ? undefined : false} asChild>
      <div
        ref={labelRef}
        className="w-full min-w-0 truncate"
        style={{ fontFamily: option.value || defaultFontPreviewFamily }}>
        {option.label}
      </div>
    </Tooltip>
  )
}

export async function confirmMenuPresentationModeChange({
  currentMode,
  mode,
  setMenuPresentationMode,
  setTimeoutTimer,
  t
}: MenuPresentationModeChangeOptions): Promise<void> {
  if (mode === currentMode) return

  const confirmed = await popup.confirm({
    title: t('settings.general.common.menu.presentation_mode.restart.title'),
    content: t('settings.general.common.menu.presentation_mode.restart.content'),
    okText: t('common.confirm'),
    cancelText: t('common.cancel'),
    centered: true
  })
  if (!confirmed) return

  try {
    await setMenuPresentationMode(mode)
  } catch (error) {
    toast.error(formatErrorMessage(error))
    throw error
  }

  setTimeoutTimer(
    'handleMenuPresentationModeChange',
    () => {
      void ipcApi.request('app.relaunch')
    },
    500
  )
}

function renderFontOption(option: ComboboxOption) {
  return <FontOption option={option} />
}

interface AppearanceSettingsDeps {
  menuPresentationMode: MenuPresentationMode
  setCurrentZoom: Dispatch<SetStateAction<number>>
  setMenuPresentationMode: (mode: MenuPresentationMode) => Promise<unknown> | unknown
  setTimeoutTimer: (key: string, callback: () => void, delay: number) => void
  setUseSystemTitleBar: (checked: boolean) => Promise<unknown> | unknown
  setUserTheme: ReturnType<typeof useUserTheme>['setUserTheme']
  setWindowStyle: (style: 'transparent' | 'opaque') => Promise<unknown> | unknown
  t: TFunction
  userTheme: ReturnType<typeof useUserTheme>['userTheme']
}

function createAppearanceSettingsActions(depsRef: { current: AppearanceSettingsDeps }) {
  const handleUserFontChange = (value: string) => {
    const { setUserTheme, userTheme } = depsRef.current
    setUserTheme({
      ...userTheme,
      userFontFamily: value
    })
  }

  const handleUserCodeFontChange = (value: string) => {
    const { setUserTheme, userTheme } = depsRef.current
    setUserTheme({
      ...userTheme,
      userCodeFontFamily: value
    })
  }

  return {
    handleColorPrimaryChange: (colorHex: string) => {
      const { setUserTheme, userTheme } = depsRef.current
      setUserTheme({
        ...userTheme,
        colorPrimary: colorHex
      })
    },
    handleMenuPresentationModeChange: (mode: MenuPresentationMode) => {
      const { menuPresentationMode, setMenuPresentationMode, setTimeoutTimer, t } = depsRef.current
      void confirmMenuPresentationModeChange({
        currentMode: menuPresentationMode,
        mode,
        setMenuPresentationMode,
        setTimeoutTimer,
        t
      })
    },
    handleUseSystemTitleBarChange: async (checked: boolean) => {
      const { setTimeoutTimer, setUseSystemTitleBar, t } = depsRef.current
      const confirmed = await popup.confirm({
        title: t('settings.use_system_title_bar.confirm.title'),
        content: t('settings.use_system_title_bar.confirm.content'),
        okText: t('common.confirm'),
        cancelText: t('common.cancel'),
        centered: true
      })
      if (!confirmed) return

      try {
        await setUseSystemTitleBar(checked)
      } catch (error) {
        toast.error(formatErrorMessage(error))
        throw error
      }

      setTimeoutTimer(
        'handleUseSystemTitleBarChange',
        () => {
          void ipcApi.request('app.relaunch')
        },
        500
      )
    },
    handleUserCodeFontChange,
    handleUserCodeFontComboboxChange: (value: string | string[]) => {
      handleUserCodeFontChange(Array.isArray(value) ? '' : value)
    },
    handleUserFontChange,
    handleUserFontComboboxChange: (value: string | string[]) => {
      handleUserFontChange(Array.isArray(value) ? '' : value)
    },
    handleWindowStyleChange: (checked: boolean) => {
      void depsRef.current.setWindowStyle(checked ? 'transparent' : 'opaque')
    },
    handleZoomFactor: async (delta: number, reset: boolean = false) => {
      const zoomFactor = await ipcApi.request('app.adjust_zoom', { delta, reset })
      depsRef.current.setCurrentZoom(zoomFactor)
    }
  }
}

const AppearanceSettings: FC = () => {
  const { t } = useTranslation()
  const { theme, settedTheme, setTheme } = useTheme()
  const { setTimeoutTimer } = useTimer()
  const { userTheme, setUserTheme } = useUserTheme()

  const [windowStyle, setWindowStyle] = usePreference('ui.window_style')
  const [menuPresentationMode, setMenuPresentationMode] = usePreference('menu.presentation_mode')
  const [customCss, setCustomCss] = usePreference('ui.custom_css')
  const [fontSize] = usePreference('chat.message.font_size')
  const [useSystemTitleBar, setUseSystemTitleBar] = usePreference('app.use_system_title_bar')
  const [topicListPosition, setTopicListPosition] = usePreference('topic.tab.position')
  const [sessionListPosition, setSessionListPosition] = usePreference('agent.session.position')
  const [codeExecution, setCodeExecution] = useMultiplePreferences({
    enabled: 'chat.code.execution.enabled',
    timeoutMinutes: 'chat.code.execution.timeout_minutes'
  })
  const [codeImageTools, setCodeImageTools] = usePreference('chat.code.image_tools')

  const [currentZoom, setCurrentZoom] = useState(1.0)
  const [fontList, setFontList] = useState<string[]>([])
  const isDefaultZoom = Math.abs(currentZoom - DEFAULT_ZOOM_FACTOR) < 0.001

  const themeOptions: ThemePreviewOption[] = [
    { value: ThemeMode.light, label: t('settings.theme.light'), icon: Sun },
    { value: ThemeMode.dark, label: t('settings.theme.dark'), icon: Moon },
    { value: ThemeMode.system, label: t('settings.theme.system'), icon: Monitor }
  ]

  useEffect(() => {
    const loadSystemFonts = async () => {
      try {
        const fonts = await ipcApi.request('system.get_fonts')
        setFontList(fonts)
      } catch (error) {
        logger.error('Failed to get system fonts', error as Error)
      }
    }

    const updateCurrentZoom = async () => {
      try {
        const factor = await ipcApi.request('app.adjust_zoom', { delta: 0 })
        setCurrentZoom(factor)
      } catch (error) {
        logger.error('Failed to get current zoom factor', error as Error)
      }
    }

    void loadSystemFonts()
    void updateCurrentZoom()

    const handleResize = () => {
      void updateCurrentZoom()
    }

    window.addEventListener('resize', handleResize)

    return () => {
      window.removeEventListener('resize', handleResize)
    }
  }, [])

  const menuPresentationModeOptions = useMemo(
    () => [
      { value: 'cherry' as const, label: t('settings.general.common.menu.presentation_mode.cherry') },
      { value: 'native' as const, label: t('settings.general.common.menu.presentation_mode.native') }
    ],
    [t]
  )

  const listPositionOptions = useMemo(
    () => [
      { value: 'left' as const, label: t('settings.topic.position.left') },
      { value: 'right' as const, label: t('settings.topic.position.right') }
    ],
    [t]
  )

  const fontOptions = useMemo<ComboboxOption[]>(
    () => [
      {
        label: t('settings.display.font.default'),
        value: ''
      },
      ...fontList.map((font) => ({ label: font, value: font }))
    ],
    [fontList, t]
  )

  const [depsRef] = useState<{ current: AppearanceSettingsDeps }>(() => ({
    current: {
      menuPresentationMode,
      setCurrentZoom,
      setMenuPresentationMode,
      setTimeoutTimer,
      setUseSystemTitleBar,
      setUserTheme,
      setWindowStyle,
      t,
      userTheme
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      menuPresentationMode,
      setCurrentZoom,
      setMenuPresentationMode,
      setTimeoutTimer,
      setUseSystemTitleBar,
      setUserTheme,
      setWindowStyle,
      t,
      userTheme
    }
  }, [
    depsRef,
    menuPresentationMode,
    setMenuPresentationMode,
    setTimeoutTimer,
    setUseSystemTitleBar,
    setUserTheme,
    setWindowStyle,
    t,
    userTheme
  ])
  const [actions] = useState(() => createAppearanceSettingsActions(depsRef))

  return (
    <SettingsContentColumn theme={theme}>
      <SettingsPageHeader
        title={t('settings.appearance.title')}
        description={t('settings.appearance.description')}
        className="mb-5"
      />
      <SettingGroup theme={theme} variant="plain" className={cn(settingsFlatGroupClassName, 'mt-6')}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.theme.title')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <div id="setting-appearance-theme-mode" className="scroll-mt-6">
          <ThemePreviewSelector value={settedTheme} options={themeOptions} onChange={setTheme} />
        </div>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-appearance-theme-color-primary" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.theme.color_primary')}</SettingRowTitle>
          <WideControlRow>
            <ThemeColorPicker
              value={userTheme.colorPrimary}
              presets={THEME_COLOR_PRESETS}
              onChange={actions.handleColorPrimaryChange}
              ariaLabel={t('settings.theme.color_primary')}
              className="w-full justify-end"
            />
          </WideControlRow>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>

      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.general.common.sections.display')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        {isLinux && (
          <>
            <SettingRow>
              <SettingRowTitle>{t('settings.use_system_title_bar.title')}</SettingRowTitle>
              <Switch checked={useSystemTitleBar} onCheckedChange={actions.handleUseSystemTitleBarChange} />
            </SettingRow>
            <SettingDivider className={settingsFlatDividerClassName} />
          </>
        )}
        <SettingRow id="setting-appearance-zoom" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.zoom.title')}</SettingRowTitle>
          <ZoomButtonGroup>
            {!isDefaultZoom && (
              <Button
                onClick={() => actions.handleZoomFactor(0, true)}
                variant="ghost"
                size="icon"
                aria-label={t('preview.reset')}
                className="size-8 text-muted-foreground">
                <ResetIcon size="14" />
              </Button>
            )}
            <Button
              onClick={() => actions.handleZoomFactor(-0.1)}
              variant="ghost"
              size="icon"
              aria-label={t('preview.zoom_out')}
              className="size-8 text-muted-foreground">
              <Minus size="14" />
            </Button>
            <ZoomValue>{Math.round(currentZoom * 100)}%</ZoomValue>
            <Button
              onClick={() => actions.handleZoomFactor(0.1)}
              variant="ghost"
              size="icon"
              aria-label={t('preview.zoom_in')}
              className="size-8 text-muted-foreground">
              <Plus size="14" />
            </Button>
          </ZoomButtonGroup>
        </SettingRow>
        {isMac && (
          <>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow>
              <SettingRowTitle>{t('settings.theme.window.style.transparent')}</SettingRowTitle>
              <Switch checked={windowStyle === 'transparent'} onCheckedChange={actions.handleWindowStyleChange} />
            </SettingRow>
          </>
        )}
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-appearance-menu-presentation-mode" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.general.common.menu.presentation_mode.title')}</SettingRowTitle>
          <SegmentedControl<MenuPresentationMode>
            value={menuPresentationMode}
            aria-label={t('settings.general.common.menu.presentation_mode.title')}
            onValueChange={actions.handleMenuPresentationModeChange}
            options={menuPresentationModeOptions}
            size="sm"
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-appearance-chat-list-position" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.display.list_position.chat')}</SettingRowTitle>
          <SegmentedControl<TopicTabPosition>
            value={topicListPosition}
            onValueChange={setTopicListPosition}
            options={listPositionOptions}
            aria-label={t('settings.display.list_position.chat')}
            size="sm"
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-appearance-work-list-position" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.display.list_position.work')}</SettingRowTitle>
          <SegmentedControl<TopicTabPosition>
            value={sessionListPosition}
            onValueChange={setSessionListPosition}
            options={listPositionOptions}
            aria-label={t('settings.display.list_position.work')}
            size="sm"
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>

      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.display.font.title')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-appearance-font-global" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.display.font.global')}</SettingRowTitle>
          <SelectorRow className="gap-2">
            {userTheme.userFontFamily && (
              <Button
                onClick={() => actions.handleUserFontChange('')}
                variant="ghost"
                size="icon"
                className="size-8 text-muted-foreground">
                <ResetIcon size="14" />
              </Button>
            )}
            <div className="min-w-0 flex-1">
              <Combobox
                placeholder={t('settings.display.font.select')}
                emptyText={t('common.no_results')}
                options={fontOptions}
                value={userTheme.userFontFamily || ''}
                onChange={actions.handleUserFontComboboxChange}
                renderOption={renderFontOption}
                searchPlacement="trigger"
                className={fontComboboxClassName}
                triggerStyle={{ fontFamily: userTheme.userFontFamily || defaultFontPreviewFamily }}
                popoverClassName="max-h-[320px] w-(--radix-popover-trigger-width) overflow-y-auto"
              />
            </div>
          </SelectorRow>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-appearance-font-code" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.display.font.code')}</SettingRowTitle>
          <SelectorRow className="gap-2">
            {userTheme.userCodeFontFamily && (
              <Button
                onClick={() => actions.handleUserCodeFontChange('')}
                variant="ghost"
                size="icon"
                className="size-8 text-muted-foreground">
                <ResetIcon size="14" />
              </Button>
            )}
            <div className="min-w-0 flex-1">
              <Combobox
                placeholder={t('settings.display.font.select')}
                emptyText={t('common.no_results')}
                options={fontOptions}
                value={userTheme.userCodeFontFamily || ''}
                onChange={actions.handleUserCodeFontComboboxChange}
                renderOption={renderFontOption}
                searchPlacement="trigger"
                className={fontComboboxClassName}
                triggerStyle={{ fontFamily: userTheme.userCodeFontFamily || defaultFontPreviewFamily }}
                popoverClassName="max-h-[320px] w-(--radix-popover-trigger-width) overflow-y-auto"
              />
            </div>
          </SelectorRow>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>

      <ChatPreferenceSections />

      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('chat.settings.code_execution.title')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-appearance-code-execution-enabled" className="scroll-mt-6">
          <SettingRowTitle>
            <span>{t('chat.settings.code_execution.title')}</span>
            <HelpTooltip content={t('chat.settings.code_execution.tip')} />
          </SettingRowTitle>
          <Switch
            checked={codeExecution.enabled}
            onCheckedChange={(checked) => setCodeExecution({ enabled: checked })}
          />
        </SettingRow>
        {codeExecution.enabled && (
          <>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow>
              <SettingRowTitle>
                <span>{t('chat.settings.code_execution.timeout_minutes.label')}</span>
                <HelpTooltip content={t('chat.settings.code_execution.timeout_minutes.tip')} />
              </SettingRowTitle>
              <InputNumber
                size="small"
                aria-label={t('chat.settings.code_execution.timeout_minutes.label')}
                className={cn(settingsControlClasses.compact, 'h-8 text-right text-sm')}
                min={1}
                max={60}
                step={1}
                value={codeExecution.timeoutMinutes}
                onBlur={(value) => setCodeExecution({ timeoutMinutes: value ?? 1 })}
              />
            </SettingRow>
          </>
        )}
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-appearance-code-image-tools" className="scroll-mt-6">
          <SettingRowTitle>
            <span>{t('chat.settings.code_image_tools.label')}</span>
            <HelpTooltip content={t('chat.settings.code_image_tools.tip')} />
          </SettingRowTitle>
          <Switch checked={codeImageTools} onCheckedChange={setCodeImageTools} />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>

      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.display.custom.css.label')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        {hasV1CustomCssMarker(customCss) && (
          <SettingDescription>{t('settings.display.custom.css.migration_notice')}</SettingDescription>
        )}
        {/* The frame clips the editor, so it draws the editor's focus border and halo. */}
        <div
          id="setting-appearance-custom-css"
          className="scroll-mt-6 overflow-hidden rounded-lg border border-border-subtle has-[.cm-content:focus-visible]:border-ring has-[.cm-content:focus-visible]:outline-3">
          <LazyCodeEditor
            fontSize={fontSize - 1}
            value={customCss}
            language="css"
            placeholder={t('settings.display.custom.css.placeholder')}
            onChange={(value) => setCustomCss(value)}
            height="56vh"
            expanded={false}
            wrapped
            options={{
              autocompletion: true,
              lineNumbers: true,
              foldGutter: true,
              keymap: true
            }}
          />
        </div>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
    </SettingsContentColumn>
  )
}

const ThemePreview = ({ mode }: { mode: ThemeMode }) => {
  if (mode === ThemeMode.system) {
    return (
      <div className="flex aspect-video w-full overflow-hidden rounded-md border border-neutral-400">
        <div className="flex w-1/2 bg-white">
          <div className="w-1/3 border-r border-neutral-200 bg-neutral-100 p-1">
            <div className="size-1.5 rounded-full bg-neutral-400" />
          </div>
          <div className="flex-1 p-1.5">
            <div className="h-1.5 w-3/4 rounded-full bg-neutral-300" />
            <div className="mt-1.5 h-1 w-full rounded-full bg-neutral-200" />
            <div className="mt-1 h-1 w-2/3 rounded-full bg-neutral-200" />
          </div>
        </div>
        <div className="flex w-1/2 bg-neutral-950">
          <div className="w-1/3 border-r border-neutral-700 bg-neutral-900 p-1">
            <div className="size-1.5 rounded-full bg-neutral-500" />
          </div>
          <div className="flex-1 p-1.5">
            <div className="h-1.5 w-3/4 rounded-full bg-neutral-600" />
            <div className="mt-1.5 h-1 w-full rounded-full bg-neutral-800" />
            <div className="mt-1 h-1 w-2/3 rounded-full bg-neutral-800" />
          </div>
        </div>
      </div>
    )
  }

  const isDarkPreview = mode === ThemeMode.dark

  return (
    <div
      className={cn(
        'flex aspect-video w-full overflow-hidden rounded-md border',
        isDarkPreview ? 'border-neutral-700 bg-neutral-950' : 'border-neutral-300 bg-white'
      )}>
      <div
        className={cn(
          'w-1/4 border-r p-1.5',
          isDarkPreview ? 'border-neutral-700 bg-neutral-900' : 'border-neutral-200 bg-neutral-100'
        )}>
        <div className={cn('size-1.5 rounded-full', isDarkPreview ? 'bg-neutral-500' : 'bg-neutral-400')} />
        <div className={cn('mt-1.5 h-1 w-full rounded-full', isDarkPreview ? 'bg-neutral-700' : 'bg-neutral-300')} />
        <div className={cn('mt-1 h-1 w-2/3 rounded-full', isDarkPreview ? 'bg-neutral-700' : 'bg-neutral-300')} />
      </div>
      <div className="flex-1 p-2">
        <div className={cn('h-1.5 w-1/2 rounded-full', isDarkPreview ? 'bg-neutral-600' : 'bg-neutral-300')} />
        <div className={cn('mt-2 h-1 w-full rounded-full', isDarkPreview ? 'bg-neutral-800' : 'bg-neutral-200')} />
        <div className={cn('mt-1 h-1 w-3/4 rounded-full', isDarkPreview ? 'bg-neutral-800' : 'bg-neutral-200')} />
      </div>
    </div>
  )
}

const ThemePreviewSelector = ({
  value,
  options,
  onChange
}: {
  value: ThemeMode
  options: ThemePreviewOption[]
  onChange: (value: ThemeMode) => unknown
}) => (
  <div className="grid w-full grid-cols-3 gap-2">
    {options.map((option) => {
      const Icon = option.icon

      return (
        <button
          key={option.value}
          type="button"
          aria-label={option.label}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          className="group min-w-0 cursor-pointer rounded-lg pb-1.5 text-foreground outline-none">
          {/* The preview frame draws the focus halo for the whole card. */}
          <div
            className={cn(
              'rounded-lg border bg-background-subtle p-1.5 transition-colors',
              'group-focus-visible:border-ring group-focus-visible:bg-accent group-focus-visible:outline-3',
              value === option.value
                ? 'border-primary ring-2 ring-primary/20'
                : 'border-border group-hover:border-border-strong group-hover:bg-accent'
            )}>
            <ThemePreview mode={option.value} />
          </div>
          <span className="mt-2 flex items-center justify-center gap-1.5 text-sm">
            <Icon className="size-4" />
            <span className="truncate">{option.label}</span>
          </span>
        </button>
      )
    })}
  </div>
)

const ZoomButtonGroup = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('flex w-full max-w-52.5 min-w-0 items-center justify-end', className)} {...props} />
)

const SelectorRow = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('flex min-w-0 items-center justify-end', settingsFlatFieldClassName, className)} {...props} />
)

const WideControlRow = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('flex w-full max-w-95 min-w-0 items-center justify-end', className)} {...props} />
)

const ZoomValue = ({ className, ...props }: React.ComponentPropsWithoutRef<'span'>) => (
  <span className={cn('mx-1.25 w-10 text-center', className)} {...props} />
)

export default AppearanceSettings
