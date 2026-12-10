import { useNavigate } from '@tanstack/react-router'
import {
  ChevronRight,
  Cloud,
  DatabaseBackup,
  Info,
  Languages,
  LayoutTemplate,
  type LucideIcon,
  MessageSquare,
  Palette,
  PictureInPicture2,
  Plus,
  Settings2,
  TextCursorInput,
  UserRound
} from 'lucide-react'
import { type ReactNode, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { DefaultModelSelector } from '@renderer/components/DefaultModelSelector'
import {
  SettingDescription,
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn
} from '@renderer/components/SettingsPrimitives'
import { UserAvatar } from '@renderer/components/Sidebar'
import useAvatar from '@renderer/hooks/useAvatar'
import { useCherryCloudReceipt } from '@renderer/hooks/useCherryCloudReceipt'
import { useDefaultModel, useModels } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import { useTheme } from '@renderer/hooks/useTheme'
import { getThemeModeLabelKey } from '@renderer/i18n/label'
import { appLanguageOptions, isAppLanguage } from '@renderer/i18n/languages'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'
import type { Model } from '@shared/data/types/model'
import { isNonChatModel } from '@shared/utils/model'

import { InterfaceModeControl } from './LabsSettings'
import { MinimalModelConnection } from './ProviderSettings'
import { settingsControlClasses, settingsFlatDividerClassName, settingsSelectContentClassName } from './settingsStyles'

const rowClassName = 'min-h-11 py-1.5'
const selectClassName = cn('ml-auto', settingsControlClasses.compact)
const dividerClassName = cn(settingsFlatDividerClassName, 'my-0')

function SettingsSection({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  const titleId = useId()
  return (
    <section aria-labelledby={titleId} className="min-w-0 px-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h2 id={titleId} className="text-sm font-semibold text-foreground">
          {title}
        </h2>
        {action}
      </div>
      <SettingGroup variant="plain" className="mt-0 border-t-0 pt-0">
        <SettingDivider className={dividerClassName} />
        {children}
        <SettingDivider className={dividerClassName} />
      </SettingGroup>
    </section>
  )
}

function SettingsItemLabel({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <span
        aria-hidden
        className="flex size-6.5 shrink-0 items-center justify-center rounded-full bg-accent dark:size-4 dark:bg-transparent">
        <Icon className="lucide-custom size-4 text-foreground/75 dark:text-muted-foreground" />
      </span>
      <span>{children}</span>
    </span>
  )
}

function SettingsLink({
  icon,
  label,
  children,
  onClick
}: {
  icon: LucideIcon
  label: string
  children?: ReactNode
  onClick: () => void
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      className={cn(
        'group/settings-link h-auto w-full justify-between gap-3 rounded-none bg-transparent px-0 text-sm font-normal whitespace-normal',
        'cursor-pointer hover:bg-transparent hover:text-foreground focus-visible:ring-inset',
        rowClassName
      )}
      onClick={onClick}>
      <span className="flex min-w-0 flex-1 items-center justify-between gap-3 text-left">
        <SettingsItemLabel icon={icon}>{label}</SettingsItemLabel>
        {children}
      </span>
      <ChevronRight
        aria-hidden
        className="lucide-custom size-4 text-foreground/75 group-hover/settings-link:text-foreground group-focus-visible/settings-link:text-foreground dark:text-muted-foreground"
      />
    </Button>
  )
}

export function MinimalSettingsHome({ onOpenAll }: { onOpenAll: () => void }) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const { receipt } = useCherryCloudReceipt()
  const { settedTheme, setTheme } = useTheme()
  const [userName] = usePreference('app.user.name')
  const avatar = useAvatar()
  const [language, setLanguage] = usePreference('app.language')
  const { defaultModel, isDefaultModelLoading, setDefaultModel } = useDefaultModel()
  const { providers, hasLoaded: providersLoaded, error: providersError } = useProviders()
  const { models, isLoading: modelsLoading, error: modelsError } = useModels({ enabled: true })
  const modeLabelId = useId()
  const modelLabelId = useId()
  const themeLabelId = useId()
  const languageLabelId = useId()
  const [connecting, setConnecting] = useState(false)
  const currentLanguage = language ?? i18n?.resolvedLanguage
  const modelCatalogReady = providersLoaded && !providersError && !modelsLoading && !modelsError
  const enabledProviderIds = new Set(providers.filter((provider) => provider.isEnabled).map((provider) => provider.id))
  const isAvailableChatModel = (model: Model) => enabledProviderIds.has(model.providerId) && !isNonChatModel(model)
  const availableModels = models.filter(isAvailableChatModel)
  const selectedChatModel = availableModels.find((model) => model.id === defaultModel?.id)
  const canSelectModel = availableModels.length > 0
  const open = (to: string) => void navigate({ to })
  const connect = () => {
    if (providers.length > 0) setConnecting(true)
    else open('/settings/provider')
  }
  const reportFailure = () => toast.error(t('common.error'))

  return (
    <SettingsContentColumn innerClassName="flex flex-col gap-6">
      <SettingsSection title={t('settings.menuGroups.account')}>
        <SettingsLink icon={UserRound} label={t('settings.profile.title')} onClick={() => open('/settings/profile')}>
          <span className="flex max-w-1/2 min-w-0 items-center gap-2">
            <span className="shrink-0" aria-hidden>
              <UserAvatar user={{ name: userName || t('settings.profile.title'), avatar }} className="size-6" />
            </span>
            {userName && <span className="min-w-0 truncate text-muted-foreground">{userName}</span>}
          </span>
        </SettingsLink>
      </SettingsSection>
      <SettingsSection
        title={t('settings.model')}
        action={
          canSelectModel && (
            <Button
              size="sm"
              variant="ghost"
              className="ml-auto h-8 text-muted-foreground hover:text-foreground"
              onClick={connect}>
              <Plus aria-hidden className="size-3.5" />
              {t('settings.minimal.connect_model')}
            </Button>
          )
        }>
        <SettingRow className={rowClassName}>
          <div className="min-w-0">
            <SettingRowTitle id={modelLabelId}>
              <SettingsItemLabel icon={MessageSquare}>{t('settings.minimal.chat_model')}</SettingsItemLabel>
            </SettingRowTitle>
            {modelCatalogReady && !canSelectModel && (
              <SettingDescription className="ms-9 mt-1 dark:ms-6.5">
                {t('settings.minimal.connect_model_hint')}
              </SettingDescription>
            )}
          </div>
          {canSelectModel ? (
            <div
              role="group"
              aria-labelledby={modelLabelId}
              className={cn('ml-auto flex min-w-0', settingsControlClasses.model)}>
              <DefaultModelSelector
                model={selectedChatModel}
                providers={providers}
                filter={isAvailableChatModel}
                className="h-8 px-3"
                placeholder={t(isDefaultModelLoading ? 'common.loading' : 'settings.models.empty')}
                onSelect={(model) => {
                  if (model) void setDefaultModel(model).catch(reportFailure)
                }}
              />
            </div>
          ) : modelCatalogReady ? (
            <div className="ml-auto flex flex-wrap justify-end gap-2">
              {receipt?.status.phase === 'signed-out' && (
                <Button size="sm" variant="outline" onClick={() => open('/settings/profile')}>
                  {t('onboarding.welcome.login_cherry_cloud')}
                </Button>
              )}
              <Button size="sm" onClick={connect}>
                {t('settings.minimal.connect_model')}
              </Button>
            </div>
          ) : (
            <span className="text-sm text-muted-foreground" role="status">
              {t(modelsError || providersError ? 'common.error' : 'common.loading')}
            </span>
          )}
        </SettingRow>
        {(canSelectModel || !modelCatalogReady) && (
          <>
            <SettingDivider className={dividerClassName} />
            <SettingsLink
              icon={Cloud}
              label={t('settings.provider.title')}
              onClick={() => open('/settings/provider')}
            />
          </>
        )}
      </SettingsSection>
      <SettingsSection title={t('settings.menuGroups.personal')}>
        <SettingRow className={rowClassName}>
          <SettingRowTitle id={themeLabelId}>
            <SettingsItemLabel icon={Palette}>{t('settings.theme.title')}</SettingsItemLabel>
          </SettingRowTitle>
          <Select value={settedTheme} onValueChange={(value) => setTheme(value as ThemeMode)}>
            <SelectTrigger size="sm" className={selectClassName} aria-labelledby={themeLabelId}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent className={settingsSelectContentClassName} align="end">
              {[ThemeMode.system, ThemeMode.light, ThemeMode.dark].map((theme) => (
                <SelectItem key={theme} value={theme}>
                  {t(getThemeModeLabelKey(theme))}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingDivider className={dividerClassName} />
        <SettingRow className={rowClassName}>
          <SettingRowTitle id={languageLabelId}>
            <SettingsItemLabel icon={Languages}>{t('settings.general.interface_language')}</SettingsItemLabel>
          </SettingRowTitle>
          <Select
            value={currentLanguage}
            onValueChange={(value) => {
              if (isAppLanguage(value)) void setLanguage(value).catch(reportFailure)
            }}>
            <SelectTrigger size="sm" className={selectClassName} aria-labelledby={languageLabelId}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent className={settingsSelectContentClassName} align="end">
              {appLanguageOptions.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingDivider className={dividerClassName} />
        <SettingRow className={rowClassName}>
          <SettingRowTitle id={modeLabelId}>
            <SettingsItemLabel icon={LayoutTemplate}>{t('settings.labs.mode')}</SettingsItemLabel>
          </SettingRowTitle>
          <div className="ml-auto shrink-0">
            <InterfaceModeControl labelledBy={modeLabelId} size="sm" />
          </div>
        </SettingRow>
        <SettingDivider className={dividerClassName} />
        <SettingsLink
          icon={PictureInPicture2}
          label={t('settings.quickAssistant.title')}
          onClick={() => open('/settings/quick-assistant')}
        />
        <SettingDivider className={dividerClassName} />
        <SettingsLink
          icon={TextCursorInput}
          label={t('selection.name')}
          onClick={() => open('/settings/selection-assistant')}
        />
      </SettingsSection>
      <SettingsSection title={t('settings.menuGroups.system')}>
        <SettingRow className={rowClassName}>
          <SettingRowTitle>
            <SettingsItemLabel icon={DatabaseBackup}>{t('settings.general.backup.title')}</SettingsItemLabel>
          </SettingRowTitle>
          <div className="ml-auto flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              className="h-8"
              onClick={() =>
                void import('./DataSettings/BackupPopup')
                  .then(({ default: popup }) => popup.show())
                  .catch(reportFailure)
              }>
              {t('settings.general.backup.button')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-8"
              onClick={() =>
                void import('./DataSettings/RestorePopup')
                  .then(({ default: popup }) => popup.show())
                  .catch(reportFailure)
              }>
              {t('settings.general.restore.button')}
            </Button>
          </div>
        </SettingRow>
        <SettingDivider className={dividerClassName} />
        <SettingsLink icon={Info} label={t('settings.about.label')} onClick={() => open('/settings/about')} />
        <SettingDivider className={dividerClassName} />
        <SettingsLink icon={Settings2} label={t('settings.minimal.all_settings')} onClick={onOpenAll} />
      </SettingsSection>
      {connecting && (
        <MinimalModelConnection
          providers={providers}
          onClose={() => setConnecting(false)}
          onOpenProviders={(providerId) => {
            setConnecting(false)
            void navigate({ to: '/settings/provider', search: { id: providerId } })
          }}
        />
      )}
    </SettingsContentColumn>
  )
}
