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

const groupClassName = cn(
  'mt-0 overflow-hidden rounded-xl border border-border bg-card p-0 dark:bg-accent/35',
  '[&>*+*]:relative [&>*+*]:before:pointer-events-none [&>*+*]:before:absolute [&>*+*]:before:inset-x-4',
  '[&>*+*]:before:top-0 [&>*+*]:before:h-px [&>*+*]:before:bg-border dark:[&>*+*]:before:bg-border-subtle'
)
const rowClassName = 'min-h-12 px-4 py-1.5'
const controlClassName = 'not-dark:border-border-strong not-dark:bg-background'
const selectClassName = cn('w-40 not-dark:[&>svg:last-child]:opacity-100', controlClassName)

function SettingsSection({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  const titleId = useId()
  return (
    <section aria-labelledby={titleId} className="flex min-w-0 flex-col gap-2 dark:gap-1">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4">
        <h2 id={titleId} className="text-sm font-semibold text-foreground dark:font-medium dark:text-muted-foreground">
          {title}
        </h2>
        {action}
      </div>
      <SettingGroup variant="plain" className={groupClassName}>
        {children}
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
        'group/settings-link h-auto min-h-12 w-full justify-between gap-3 rounded-none px-4 py-2 text-sm font-normal whitespace-normal',
        'cursor-pointer transition-colors hover:bg-transparent hover:text-foreground focus-visible:bg-accent/70 motion-reduce:transition-none',
        'before:transition-opacity first:before:hidden focus-visible:before:opacity-0 motion-reduce:before:transition-none'
      )}
      onClick={onClick}>
      <span className="flex min-w-0 flex-1 items-center justify-between gap-3 text-left">
        <SettingsItemLabel icon={icon}>{label}</SettingsItemLabel>
        {children}
      </span>
      <ChevronRight
        aria-hidden
        className="lucide-custom size-4 translate-x-1.25 text-foreground/75 group-hover/settings-link:text-foreground group-focus-visible/settings-link:text-foreground dark:text-muted-foreground"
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
    <SettingsContentColumn
      className="not-dark:bg-sidebar"
      contentProps={{ className: 'py-3.5 @2xl/settings:py-3.5' }}
      innerClassName="flex flex-col gap-5 dark:gap-4">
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
              className="ml-auto pr-0 text-muted-foreground underline-offset-4 hover:bg-transparent hover:text-foreground focus-visible:bg-transparent focus-visible:text-foreground focus-visible:underline"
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
            <div role="group" aria-labelledby={modelLabelId} className="ml-auto flex w-full max-w-80 min-w-0">
              <DefaultModelSelector
                model={selectedChatModel}
                providers={providers}
                filter={isAvailableChatModel}
                className={cn('h-8 px-3', controlClassName)}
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
          <SettingsLink icon={Cloud} label={t('settings.provider.title')} onClick={() => open('/settings/provider')} />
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
            <SelectContent>
              {[ThemeMode.system, ThemeMode.light, ThemeMode.dark].map((theme) => (
                <SelectItem key={theme} value={theme}>
                  {t(getThemeModeLabelKey(theme))}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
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
            <SelectContent>
              {appLanguageOptions.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingRow className={rowClassName}>
          <SettingRowTitle id={modeLabelId}>
            <SettingsItemLabel icon={LayoutTemplate}>{t('settings.labs.mode')}</SettingsItemLabel>
          </SettingRowTitle>
          <InterfaceModeControl labelledBy={modeLabelId} size="sm" />
        </SettingRow>
        <SettingsLink
          icon={PictureInPicture2}
          label={t('settings.quickAssistant.title')}
          onClick={() => open('/settings/quick-assistant')}
        />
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
              className={cn('h-8', controlClassName)}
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
              className={cn('h-8', controlClassName)}
              onClick={() =>
                void import('./DataSettings/RestorePopup')
                  .then(({ default: popup }) => popup.show())
                  .catch(reportFailure)
              }>
              {t('settings.general.restore.button')}
            </Button>
          </div>
        </SettingRow>
        <SettingsLink icon={Info} label={t('settings.about.label')} onClick={() => open('/settings/about')} />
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
