import type { FC, ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Flex,
  InputNumber,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Slider,
  Switch
} from '@cherrystudio/ui'
import { useMultiplePreferences, usePreference } from '@data/hooks/usePreference'
import Selector from '@renderer/components/Selector'
import {
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsFlatFieldClassName,
  settingsFlatGroupClassName
} from '@renderer/components/settingsLayoutStyles'
import { SettingDivider, SettingGroup, SettingRow, SettingTitle } from '@renderer/components/SettingsPrimitives'
import { useCodeStyleThemeCatalog } from '@renderer/hooks/useCodeStyle'
import { useTheme } from '@renderer/hooks/useTheme'
import type { CodeStyleVarious } from '@renderer/types/app'
import {
  COMPOSER_SHORTCUTS,
  composerShortcutId,
  getComposerShortcutLabel,
  resolveNewlineShortcut,
  resolveSendShortcut,
  resolveSteerShortcut
} from '@renderer/utils/input'
import { isMac } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'
import { MAX_TASK_TOKEN_BUDGET, MIN_TASK_TOKEN_BUDGET } from '@shared/ai/taskTokenControl'
import type {
  ComposerHistoryRecall,
  ComposerShortcut,
  ContextUsageDisplayFormat,
  HtmlArtifactDefaultView
} from '@shared/data/preference/preferenceTypes'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'

import MessageStylePreview from './MessageStylePreview'
import { SettingRowTitleSmall, SettingSwitch } from './settingsPanelPrimitives'

type SelectOption<T extends string = string> = {
  value: T
  label: string
}
type SpellCheckOption = { readonly value: string; readonly label: string; readonly flag: string }

type ChatPreferenceSectionsProps = {
  sectionClassName?: string
}

const spellCheckLanguageOptions: readonly SpellCheckOption[] = [
  { value: 'en-US', label: 'English (US)', flag: '🇺🇸' },
  { value: 'es', label: 'Español', flag: '🇪🇸' },
  { value: 'fr', label: 'Français', flag: '🇫🇷' },
  { value: 'de', label: 'Deutsch', flag: '🇩🇪' },
  { value: 'it', label: 'Italiano', flag: '🇮🇹' },
  { value: 'pt', label: 'Português', flag: '🇵🇹' },
  { value: 'ru', label: 'Русский', flag: '🇷🇺' },
  { value: 'nl', label: 'Nederlands', flag: '🇳🇱' },
  { value: 'pl', label: 'Polski', flag: '🇵🇱' },
  { value: 'sk', label: 'Slovenčina', flag: '🇸🇰' },
  { value: 'el', label: 'Ελληνικά', flag: '🇬🇷' }
]

const ChatPreferenceSections: FC<ChatPreferenceSectionsProps> = ({ sectionClassName }) => {
  const [messageStyle, setMessageStyle] = usePreference('chat.message.style')
  const [fontSize, setFontSize] = usePreference('chat.message.font_size')
  const [storedSendShortcut, setSendMessageShortcut] = usePreference('chat.input.send_message_shortcut')
  const [steerShortcut, setSteerShortcut] = usePreference('chat.input.steer_shortcut')
  const [historyRecall, setHistoryRecall] = usePreference('chat.input.history_recall')
  const [newlineShortcut, setNewlineShortcut] = usePreference('chat.input.newline_shortcut')
  // Newline and steer are stored as null until the user overrides them; show the effective default.
  const resolvedSendShortcut = resolveSendShortcut(storedSendShortcut)
  const resolvedNewlineShortcut = resolveNewlineShortcut(newlineShortcut, resolvedSendShortcut)
  const resolvedSteerShortcut = resolveSteerShortcut(steerShortcut, resolvedSendShortcut, resolvedNewlineShortcut)
  const [enableSpellCheck, setEnableSpellCheck] = usePreference('app.spell_check.enabled')
  const [spellCheckLanguages, setSpellCheckLanguages] = usePreference('app.spell_check.languages')
  const [messageFont, setMessageFont] = usePreference('chat.message.font')
  const [confirmDeleteMessage, setConfirmDeleteMessage] = usePreference('chat.message.confirm_delete')
  const [messageNavigation, setMessageNavigation] = usePreference('chat.message.navigation_mode')
  const [narrowMode, setNarrowMode] = usePreference('chat.narrow_mode')
  const [narrowModeResizable, setNarrowModeResizable] = usePreference('chat.narrow_mode.resizable')
  const [thoughtAutoCollapse, setThoughtAutoCollapse] = usePreference('chat.message.thought.auto_collapse')
  const [keepIntermediateAssistantText, setKeepIntermediateAssistantText] = usePreference(
    'chat.message.keep_intermediate_text'
  )
  const [expandLiveProcess, setExpandLiveProcess] = usePreference('chat.message.expand_live_process')
  const [userMessageDefaultExpanded, setUserMessageDefaultExpanded] = usePreference(
    'chat.message.user_content.default_expanded'
  )
  const [multiModelMessageStyle, setMultiModelMessageStyle] = usePreference('chat.message.multi_model.style')
  const [mathEnableSingleDollar, setMathEnableSingleDollar] = usePreference('chat.message.math.single_dollar')
  const [showInputEstimatedTokens, setShowInputEstimatedTokens] = usePreference('chat.input.show_estimated_tokens')
  const [contextUsageFormat, setContextUsageFormat] = usePreference('chat.input.context_usage_format')
  const [pasteLongTextAsFile, setPasteLongTextAsFile] = usePreference('chat.input.paste_long_text_as_file')
  const [pasteLongTextThreshold, setPasteLongTextThreshold] = usePreference('chat.input.paste_long_text_threshold')
  const [renderInputMessageAsMarkdown, setRenderInputMessageAsMarkdown] = usePreference(
    'chat.message.render_as_markdown'
  )
  const [scrollToBottomOnSend, setScrollToBottomOnSend] = usePreference('chat.message.scroll_to_bottom_on_send')
  const [showMessageHeader, setShowMessageHeader] = usePreference('chat.message.show_header')
  const [taskConfirmEnabled, setTaskConfirmEnabled] = usePreference('chat.task.confirm_enabled')
  const [taskAutoMultiStepEnabled, setTaskAutoMultiStepEnabled] = usePreference('chat.task.auto_multi_step_enabled')
  const [taskShowCallDetails, setTaskShowCallDetails] = usePreference('chat.task.show_call_details')
  const [taskTokenBudget, setTaskTokenBudget] = usePreference('chat.task.token_budget')
  const [showMessageOutline, setShowMessageOutline] = usePreference('chat.message.show_outline')
  const [codeShowLineNumbers, setCodeShowLineNumbers] = usePreference('chat.code.show_line_numbers')
  const [codeCollapsible, setCodeCollapsible] = usePreference('chat.code.collapsible')
  const [codeWrappable, setCodeWrappable] = usePreference('chat.code.wrappable')
  const [codeEditor, setCodeEditor] = useMultiplePreferences({
    enabled: 'chat.code.editor.enabled',
    themeLight: 'chat.code.editor.theme_light',
    themeDark: 'chat.code.editor.theme_dark',
    highlightActiveLine: 'chat.code.editor.highlight_active_line',
    foldGutter: 'chat.code.editor.fold_gutter',
    autocompletion: 'chat.code.editor.autocompletion',
    keymap: 'chat.code.editor.keymap'
  })
  const [codeViewer, setCodeViewer] = useMultiplePreferences({
    themeLight: 'chat.code.viewer.theme_light',
    themeDark: 'chat.code.viewer.theme_dark'
  })
  const [htmlDefaultView, setHtmlDefaultView] = usePreference('chat.code.html_artifact.default_view')
  const [codeFancyBlock, setCodeFancyBlock] = usePreference('chat.code.fancy_block')
  const wideMode = !narrowMode
  const setWideMode = (checked: boolean) => setNarrowMode(!checked)

  const { theme } = useTheme()
  const { loadThemeNames, themeNames, loadCmThemeNames, cmThemeNames } = useCodeStyleThemeCatalog()
  const [fontSizeValue, setFontSizeValue] = useState(fontSize)
  const { t } = useTranslation()

  useEffect(() => {
    setFontSizeValue(fontSize)
  }, [fontSize])

  useEffect(() => {
    void loadThemeNames()
    void loadCmThemeNames()
  }, [loadThemeNames, loadCmThemeNames])

  const messageStyleItems = useMemo<SelectOption<'plain' | 'bubble'>[]>(
    () => [
      { value: 'plain', label: t('message.message.style.plain') },
      { value: 'bubble', label: t('message.message.style.bubble') }
    ],
    [t]
  )

  const messageNavigationItems = useMemo<SelectOption<'none' | 'anchor'>[]>(
    () => [
      { value: 'none', label: t('settings.messages.navigation.none') },
      { value: 'anchor', label: t('settings.messages.navigation.anchor') }
    ],
    [t]
  )

  const codeStyleItems = useMemo<SelectOption<CodeStyleVarious>[]>(
    () =>
      themeNames.map((themeName) => ({
        value: themeName,
        label: themeName === 'auto' ? t('chat.settings.code_theme.cherry_default') : themeName
      })),
    [themeNames, t]
  )

  // Send / newline / steer are mutually exclusive: each select hides the two keys already in use.
  // Bindings are arrays, so the select trades in their ids and maps back on change.
  const shortcutItemsExcluding = useCallback((...taken: ComposerShortcut[]): SelectOption<string>[] => {
    const takenIds = taken.map(composerShortcutId)
    return COMPOSER_SHORTCUTS.filter((shortcut) => !takenIds.includes(composerShortcutId(shortcut))).map(
      (shortcut) => ({ value: composerShortcutId(shortcut), label: getComposerShortcutLabel(shortcut) })
    )
  }, [])

  const setShortcutById = useCallback(
    (setter: (value: ComposerShortcut) => unknown) => (id: string) => {
      const shortcut = COMPOSER_SHORTCUTS.find((candidate) => composerShortcutId(candidate) === id)
      if (shortcut) void setter(shortcut)
    },
    []
  )

  const codeStyle = theme === ThemeMode.light ? codeViewer.themeLight : codeViewer.themeDark

  // 0 / empty = unlimited; otherwise clamp into the shared budget range.
  const commitTaskTokenBudget = (value: number | null) => {
    if (value === null || value <= 0) {
      if (taskTokenBudget !== 0) void setTaskTokenBudget(0)
      return
    }
    const next = Math.min(MAX_TASK_TOKEN_BUDGET, Math.max(MIN_TASK_TOKEN_BUDGET, Math.floor(value)))
    if (next !== taskTokenBudget) void setTaskTokenBudget(next)
  }

  const onCodeStyleChange = useCallback(
    (value: CodeStyleVarious) => {
      const field = theme === ThemeMode.light ? 'themeLight' : 'themeDark'
      void setCodeViewer({ [field]: value })
    },
    [theme, setCodeViewer]
  )

  const renderSection = (title: string, children: ReactNode) => (
    <SettingGroup theme={theme} variant="plain" className={cn(settingsFlatGroupClassName, sectionClassName)}>
      <SettingTitle role="heading" aria-level={2}>
        {title}
      </SettingTitle>
      <SettingDivider className={settingsFlatDividerClassName} />
      {children}
      <SettingDivider className={settingsFlatDividerClassName} />
    </SettingGroup>
  )

  return (
    <>
      {renderSection(
        t('settings.messages.input.title'),
        <>
          <SettingRow id="setting-appearance-send-shortcuts" className="scroll-mt-6">
            <SettingRowTitleSmall>{t('settings.messages.input.send_shortcuts')}</SettingRowTitleSmall>
            <Select
              value={composerShortcutId(resolvedSendShortcut)}
              onValueChange={setShortcutById(setSendMessageShortcut)}>
              <SelectTrigger size="sm" className={settingsFlatFieldClassName}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="text-sm">
                {shortcutItemsExcluding(resolvedNewlineShortcut, resolvedSteerShortcut).map((item) => (
                  <SelectItem className="text-sm" key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-newline-shortcuts" className="scroll-mt-6">
            <SettingRowTitleSmall>{t('settings.messages.input.newline_shortcuts')}</SettingRowTitleSmall>
            <Select
              value={composerShortcutId(resolvedNewlineShortcut)}
              onValueChange={setShortcutById(setNewlineShortcut)}>
              <SelectTrigger size="sm" className={settingsFlatFieldClassName}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="text-sm">
                {shortcutItemsExcluding(resolvedSendShortcut, resolvedSteerShortcut).map((item) => (
                  <SelectItem className="text-sm" key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-steer-shortcuts" className="scroll-mt-6">
            <SettingRowTitleSmall hint={t('settings.messages.input.steer_shortcuts_hint')}>
              {t('settings.messages.input.steer_shortcuts')}
            </SettingRowTitleSmall>
            <Select value={composerShortcutId(resolvedSteerShortcut)} onValueChange={setShortcutById(setSteerShortcut)}>
              <SelectTrigger size="sm" className={settingsFlatFieldClassName}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="text-sm">
                {shortcutItemsExcluding(resolvedSendShortcut, resolvedNewlineShortcut).map((item) => (
                  <SelectItem className="text-sm" key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-history-recall" className="scroll-mt-6">
            <SettingRowTitleSmall hint={t('settings.messages.input.history_recall_hint')}>
              {t('settings.messages.input.history_recall')}
            </SettingRowTitleSmall>
            <Select
              value={historyRecall}
              onValueChange={(value) => void setHistoryRecall(value as ComposerHistoryRecall)}>
              <SelectTrigger size="sm" className="w-[220px] text-sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="text-sm">
                <SelectItem className="text-sm" value="arrow">
                  {t('settings.messages.input.history_recall_arrow')}
                </SelectItem>
                <SelectItem className="text-sm" value="ctrl_arrow">
                  {t('settings.messages.input.history_recall_ctrl_arrow', {
                    up: getComposerShortcutLabel(['CommandOrControl', 'Up']),
                    down: getComposerShortcutLabel(['CommandOrControl', 'Down'])
                  })}
                </SelectItem>
                <SelectItem className="text-sm" value="off">
                  {t('settings.messages.input.history_recall_off')}
                </SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-spell-check" className="scroll-mt-6">
            <Flex className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2 [&_[role=combobox]]:h-8">
              <SettingRowTitleSmall>{t('settings.general.spell_check.label')}</SettingRowTitleSmall>
              {enableSpellCheck && !isMac && (
                <Selector<string>
                  size={14}
                  multiple
                  value={spellCheckLanguages}
                  placeholder={t('settings.general.spell_check.languages')}
                  onChange={(selectedLanguages) => void setSpellCheckLanguages(selectedLanguages)}
                  options={spellCheckLanguageOptions.map((lang) => ({
                    value: lang.value,
                    label: (
                      <Flex className="items-center gap-2">
                        <span role="img" aria-label={lang.flag}>
                          {lang.flag}
                        </span>
                        {lang.label}
                      </Flex>
                    )
                  }))}
                />
              )}
            </Flex>
            <Switch checked={enableSpellCheck} onCheckedChange={(checked) => void setEnableSpellCheck(checked)} />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-show-estimated-tokens" className="scroll-mt-6">
            <SettingSwitch
              checked={showInputEstimatedTokens}
              onCheckedChange={setShowInputEstimatedTokens}
              label={t('settings.messages.input.show_estimated_tokens')}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-context-usage-format" className="scroll-mt-6">
            <SettingRowTitleSmall>{t('settings.messages.input.context_usage_format.label')}</SettingRowTitleSmall>
            <Select
              value={contextUsageFormat}
              onValueChange={(value) => void setContextUsageFormat(value as ContextUsageDisplayFormat)}>
              <SelectTrigger
                aria-label={t('settings.messages.input.context_usage_format.label')}
                size="sm"
                className={settingsFlatFieldClassName}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="text-sm">
                <SelectItem value="compact">{t('settings.messages.input.context_usage_format.compact')}</SelectItem>
                <SelectItem value="exact">{t('settings.messages.input.context_usage_format.exact')}</SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-markdown-rendering-input-message" className="scroll-mt-6">
            <SettingSwitch
              checked={renderInputMessageAsMarkdown}
              onCheckedChange={setRenderInputMessageAsMarkdown}
              label={t('settings.messages.markdown_rendering_input_message')}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow className="scroll-mt-6">
            <SettingSwitch
              checked={pasteLongTextAsFile}
              onCheckedChange={setPasteLongTextAsFile}
              label={t('settings.messages.input.paste_long_text_as_file')}
            />
          </SettingRow>
          {pasteLongTextAsFile && (
            <>
              <SettingDivider className={settingsFlatDividerClassName} />
              <SettingRow>
                <SettingRowTitleSmall>{t('settings.messages.input.paste_long_text_threshold')}</SettingRowTitleSmall>
                <InputNumber
                  size="small"
                  className={cn(settingsControlClasses.compact, 'h-8 text-right text-sm')}
                  aria-label={t('settings.messages.input.paste_long_text_threshold')}
                  min={500}
                  max={10000}
                  step={100}
                  value={pasteLongTextThreshold}
                  onBlur={(value) => setPasteLongTextThreshold(value ?? 500)}
                />
              </SettingRow>
            </>
          )}
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-confirm-delete-message" className="scroll-mt-6">
            <SettingSwitch
              checked={confirmDeleteMessage}
              onCheckedChange={setConfirmDeleteMessage}
              label={t('settings.messages.input.confirm_delete_message')}
            />
          </SettingRow>
        </>
      )}
      {renderSection(
        t('settings.messages.title'),
        <>
          <SettingRow id="setting-appearance-wide-mode" className="scroll-mt-6">
            <SettingSwitch checked={wideMode} onCheckedChange={setWideMode} label={t('settings.messages.wide_mode')} />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-narrow-mode-resizable" className="scroll-mt-6">
            <SettingRowTitleSmall
              className={wideMode ? 'text-muted-foreground' : undefined}
              hint={t('settings.messages.narrow_mode_resizable.hint')}>
              {t('settings.messages.narrow_mode_resizable.label')}
            </SettingRowTitleSmall>
            <Switch
              checked={narrowModeResizable}
              disabled={wideMode}
              onCheckedChange={setNarrowModeResizable}
              aria-label={t('settings.messages.narrow_mode_resizable.label')}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-use-serif-font" className="scroll-mt-6">
            <SettingSwitch
              checked={messageFont === 'serif'}
              onCheckedChange={(checked) => setMessageFont(checked ? 'serif' : 'system')}
              label={t('settings.messages.use_serif_font')}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-thought-auto-collapse" className="scroll-mt-6">
            <SettingSwitch
              checked={thoughtAutoCollapse}
              onCheckedChange={setThoughtAutoCollapse}
              label={t('chat.settings.thought_auto_collapse.label')}
              hint={t('chat.settings.thought_auto_collapse.tip')}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-keep-intermediate-text" className="scroll-mt-6">
            <SettingSwitch
              checked={keepIntermediateAssistantText}
              onCheckedChange={setKeepIntermediateAssistantText}
              label={t('settings.messages.keep_intermediate_text.label')}
              hint={t('settings.messages.keep_intermediate_text.hint')}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-expand-live-process" className="scroll-mt-6">
            <SettingSwitch
              checked={expandLiveProcess}
              onCheckedChange={setExpandLiveProcess}
              label={t('settings.messages.expand_live_process.label')}
              hint={t('settings.messages.expand_live_process.hint')}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-user-message-default-expanded" className="scroll-mt-6">
            <SettingSwitch
              checked={userMessageDefaultExpanded}
              onCheckedChange={setUserMessageDefaultExpanded}
              label={t('settings.messages.user_content.default_expanded.label')}
              hint={t('settings.messages.user_content.default_expanded.hint')}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-scroll-to-bottom-on-send" className="scroll-mt-6">
            <SettingSwitch
              checked={scrollToBottomOnSend}
              onCheckedChange={setScrollToBottomOnSend}
              label={t('settings.messages.scroll_to_bottom_on_send.label')}
              hint={t('settings.messages.scroll_to_bottom_on_send.hint')}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-show-message-outline" className="scroll-mt-6">
            <SettingSwitch
              checked={showMessageOutline}
              onCheckedChange={(checked) => setShowMessageOutline(checked)}
              label={t('settings.messages.show_message_outline')}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-message-style" className="scroll-mt-6">
            <SettingRowTitleSmall>{t('message.message.style.label')}</SettingRowTitleSmall>
            <SegmentedControl
              value={messageStyle}
              onValueChange={setMessageStyle}
              options={messageStyleItems}
              aria-label={t('message.message.style.label')}
              size="sm"
            />
          </SettingRow>
          <div className="mt-2 mb-1 rounded-lg border border-border">
            <MessageStylePreview />
            <SettingRow
              id="setting-appearance-show-message-header"
              className="scroll-mt-6 border-t border-border px-4 py-2.5">
              <SettingRowTitleSmall
                className={messageStyle === 'bubble' ? undefined : 'text-muted-foreground'}
                hint={t('settings.messages.show_header.hint')}>
                {t('settings.messages.show_header.label')}
              </SettingRowTitleSmall>
              <Switch
                checked={showMessageHeader}
                disabled={messageStyle !== 'bubble'}
                onCheckedChange={setShowMessageHeader}
                aria-label={t('settings.messages.show_header.label')}
              />
            </SettingRow>
          </div>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-multi-model-style" className="scroll-mt-6">
            <SettingRowTitleSmall>{t('message.message.multi_model_style.label')}</SettingRowTitleSmall>
            <Select value={multiModelMessageStyle} onValueChange={setMultiModelMessageStyle}>
              <SelectTrigger size="sm" className={settingsFlatFieldClassName}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="text-sm">
                <SelectItem className="text-sm" key="fold" value="fold">
                  {t('message.message.multi_model_style.fold.label')}
                </SelectItem>
                <SelectItem className="text-sm" key="vertical" value="vertical">
                  {t('message.message.multi_model_style.vertical')}
                </SelectItem>
                <SelectItem className="text-sm" key="horizontal" value="horizontal">
                  {t('message.message.multi_model_style.horizontal')}
                </SelectItem>
                <SelectItem className="text-sm" key="grid" value="grid">
                  {t('message.message.multi_model_style.grid')}
                </SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-message-navigation" className="scroll-mt-6">
            <SettingRowTitleSmall>{t('settings.messages.navigation.label')}</SettingRowTitleSmall>
            <Select value={messageNavigation} onValueChange={setMessageNavigation}>
              <SelectTrigger size="sm" className={settingsFlatFieldClassName}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="text-sm">
                {messageNavigationItems.map((item) => (
                  <SelectItem className="text-sm" key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-message-font-size" className="scroll-mt-6">
            <SettingRowTitleSmall>{t('settings.font_size.title')}</SettingRowTitleSmall>
          </SettingRow>
          <div className="w-full pt-3">
            <Slider
              value={[fontSizeValue]}
              onValueChange={(values) => setFontSizeValue(values[0])}
              onValueCommit={(values) => setFontSize(values[0])}
              min={12}
              max={22}
              step={1}
              marks={[
                { value: 12, label: <span className="text-xs">A</span> },
                { value: 14, label: <span className="text-xs">{t('common.default')}</span> },
                { value: 22, label: <span className="text-xs">A</span> }
              ]}
            />
          </div>
        </>
      )}
      {renderSection(
        t('settings.messages.task.title'),
        <>
          <SettingRow id="setting-appearance-task-confirm-enabled" className="scroll-mt-6">
            <SettingSwitch
              checked={taskConfirmEnabled}
              onCheckedChange={setTaskConfirmEnabled}
              label={t('settings.messages.task.confirm_enabled.label')}
              hint={t('settings.messages.task.confirm_enabled.hint')}
            />
          </SettingRow>
          <SettingDivider />
          <SettingRow id="setting-appearance-task-auto-multi-step" className="scroll-mt-6">
            <SettingSwitch
              checked={taskAutoMultiStepEnabled}
              onCheckedChange={setTaskAutoMultiStepEnabled}
              label={t('settings.messages.task.auto_multi_step_enabled.label')}
              hint={t('settings.messages.task.auto_multi_step_enabled.hint')}
            />
          </SettingRow>
          <SettingDivider />
          <SettingRow id="setting-appearance-task-show-call-details" className="scroll-mt-6">
            <SettingSwitch
              checked={taskShowCallDetails}
              onCheckedChange={setTaskShowCallDetails}
              label={t('settings.messages.task.show_call_details.label')}
              hint={t('settings.messages.task.show_call_details.hint')}
            />
          </SettingRow>
          <SettingDivider />
          <SettingRow id="setting-appearance-task-token-budget" className="scroll-mt-6">
            <SettingRowTitleSmall hint={t('settings.messages.task.token_budget.hint')}>
              {t('settings.messages.task.token_budget.label')}
            </SettingRowTitleSmall>
            <InputNumber
              size="small"
              className="w-28 text-sm"
              aria-label={t('settings.messages.task.token_budget.label')}
              min={0}
              max={MAX_TASK_TOKEN_BUDGET}
              step={1000}
              value={taskTokenBudget}
              onBlur={(value) => commitTaskTokenBudget(value)}
            />
          </SettingRow>
        </>
      )}
      {renderSection(
        t('settings.math.title'),
        <>
          <SettingRow id="setting-appearance-math-single-dollar" className="scroll-mt-6">
            <SettingSwitch
              checked={mathEnableSingleDollar}
              onCheckedChange={setMathEnableSingleDollar}
              label={t('settings.math.single_dollar.label')}
              hint={t('settings.math.single_dollar.tip')}
            />
          </SettingRow>
        </>
      )}
      {renderSection(
        t('chat.settings.code.title'),
        <>
          <SettingRow id="setting-appearance-code-style" className="scroll-mt-6">
            <SettingRowTitleSmall>{t('message.message.code_style')}</SettingRowTitleSmall>
            <Select value={codeStyle} onValueChange={onCodeStyleChange}>
              <SelectTrigger
                aria-label={t('message.message.code_style')}
                size="sm"
                className={settingsFlatFieldClassName}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="text-sm">
                {codeStyleItems.map((item) => (
                  <SelectItem className="text-sm" key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-code-editor-style" className="scroll-mt-6">
            <SettingRowTitleSmall>{t('chat.settings.code_editor.title')}</SettingRowTitleSmall>
            <Select
              value={theme === ThemeMode.light ? codeEditor.themeLight : codeEditor.themeDark}
              onValueChange={(value) =>
                void setCodeEditor({ [theme === ThemeMode.light ? 'themeLight' : 'themeDark']: value })
              }>
              <SelectTrigger
                aria-label={t('chat.settings.code_editor.title')}
                size="sm"
                className={settingsFlatFieldClassName}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="text-sm">
                {cmThemeNames.map((name) => (
                  <SelectItem className="text-sm" key={name} value={name}>
                    {name === 'auto' ? t('chat.settings.code_theme.cherry_default') : name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-code-fancy-block" className="scroll-mt-6">
            <SettingSwitch
              checked={codeFancyBlock}
              onCheckedChange={setCodeFancyBlock}
              label={t('chat.settings.code_fancy_block.label')}
              hint={t('chat.settings.code_fancy_block.tip')}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-html-artifact-default-view" className="scroll-mt-6">
            <SettingRowTitleSmall
              className={codeFancyBlock ? undefined : 'text-muted-foreground'}
              hint={t('chat.settings.html_artifact_default_view.tip')}>
              {t('chat.settings.html_artifact_default_view.label')}
            </SettingRowTitleSmall>
            <Select
              value={htmlDefaultView}
              onValueChange={(value) => void setHtmlDefaultView(value as HtmlArtifactDefaultView)}>
              <SelectTrigger
                disabled={!codeFancyBlock}
                aria-label={t('chat.settings.html_artifact_default_view.label')}
                size="sm"
                className={settingsFlatFieldClassName}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="text-sm">
                <SelectItem value="preview">{t('html_artifacts.preview')}</SelectItem>
                <SelectItem value="code">{t('html_artifacts.code')}</SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-code-editor-enabled" className="scroll-mt-6">
            <SettingSwitch
              checked={codeEditor.enabled}
              onCheckedChange={(checked) => setCodeEditor({ enabled: checked })}
              label={t('chat.settings.code_editor.title')}
            />
          </SettingRow>
          {codeEditor.enabled && (
            <>
              <SettingDivider className={settingsFlatDividerClassName} />
              <SettingRow className="pl-2">
                <SettingSwitch
                  checked={codeEditor.highlightActiveLine}
                  onCheckedChange={(checked) => setCodeEditor({ highlightActiveLine: checked })}
                  label={t('chat.settings.code_editor.highlight_active_line')}
                />
              </SettingRow>
              <SettingDivider className={settingsFlatDividerClassName} />
              <SettingRow className="pl-2">
                <SettingSwitch
                  checked={codeEditor.foldGutter}
                  onCheckedChange={(checked) => setCodeEditor({ foldGutter: checked })}
                  label={t('chat.settings.code_editor.fold_gutter')}
                />
              </SettingRow>
              <SettingDivider className={settingsFlatDividerClassName} />
              <SettingRow className="pl-2">
                <SettingSwitch
                  checked={codeEditor.autocompletion}
                  onCheckedChange={(checked) => setCodeEditor({ autocompletion: checked })}
                  label={t('chat.settings.code_editor.autocompletion')}
                />
              </SettingRow>
              <SettingDivider className={settingsFlatDividerClassName} />
              <SettingRow className="pl-2">
                <SettingSwitch
                  checked={codeEditor.keymap}
                  onCheckedChange={(checked) => setCodeEditor({ keymap: checked })}
                  label={t('chat.settings.code_editor.keymap')}
                />
              </SettingRow>
            </>
          )}
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-show-line-numbers" className="scroll-mt-6">
            <SettingSwitch
              checked={codeShowLineNumbers}
              onCheckedChange={setCodeShowLineNumbers}
              label={t('chat.settings.show_line_numbers')}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-code-collapsible" className="scroll-mt-6">
            <SettingSwitch
              checked={codeCollapsible}
              onCheckedChange={setCodeCollapsible}
              label={t('chat.settings.code_collapsible')}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-appearance-code-wrappable" className="scroll-mt-6">
            <SettingSwitch
              checked={codeWrappable}
              onCheckedChange={setCodeWrappable}
              label={t('chat.settings.code_wrappable')}
            />
          </SettingRow>
        </>
      )}
    </>
  )
}

export default ChatPreferenceSections
