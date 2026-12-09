import { useLocation, useNavigate, useSearch } from '@tanstack/react-router'
import { debounce } from 'es-toolkit/compat'
import { BookOpen, Box, Bug, Building2, Github, Globe, type LucideIcon, MessageSquareText, Rss } from 'lucide-react'
import type { FC } from 'react'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Badge,
  Button,
  CircularProgress,
  HelpTooltip,
  IndicatorLight,
  SegmentedControl,
  Switch,
  Tooltip
} from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import AppLogo from '@renderer/assets/images/logo.png'
import { DoctorPopup } from '@renderer/components/doctor'
import FeedbackDialog from '@renderer/components/feedback/FeedbackDialog'
import LogoAvatar from '@renderer/components/icons/LogoAvatar'
import SandboxDialog from '@renderer/components/sandbox/SandboxDialog'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { UpgradeReleaseNotes } from '@renderer/components/UpgradeReleaseNotes'
import { useAppUpdateState } from '@renderer/hooks/useAppUpdateState'
import { useOpenReleaseNotes } from '@renderer/hooks/useOpenReleaseNotes'
import { useTheme } from '@renderer/hooks/useTheme'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import { cn } from '@renderer/utils/style'
import { UpgradeChannel } from '@shared/data/preference/preferenceTypes'
import { DOCTOR_OPEN_QUERY_PARAM, type DoctorPanel } from '@shared/utils/doctor'

import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '../settingsStyles'

const APP_LOGO_SIZE = 64

const AboutSettings: FC = () => {
  const [autoCheckUpdate, setAutoCheckUpdate] = usePreference('app.dist.auto_update.enabled')
  const [testPlan, setTestPlan] = usePreference('app.dist.test_plan.enabled')
  const [testChannel, setTestChannel] = usePreference('app.dist.test_plan.channel')

  const [version, setVersion] = useState('')
  const [isPortable, setIsPortable] = useState(false)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [sandboxOpen, setSandboxOpen] = useState(false)
  const { t } = useTranslation()
  const { theme } = useTheme()
  const showReleases = useOpenReleaseNotes()
  const location = useLocation()
  const navigate = useNavigate()
  const search: Partial<Record<typeof DOCTOR_OPEN_QUERY_PARAM, DoctorPanel>> = useSearch({ strict: false })
  const consumedDoctorPanelRef = useRef<DoctorPanel | undefined>(undefined)

  const { appUpdateState, updateAppUpdateState, checkForUpdate } = useAppUpdateState(async (releaseInfo) => {
    const { default: UpdateDialogPopup } = await import('@renderer/components/UpdateDialogPopup')
    return UpdateDialogPopup.show({ releaseInfo })
  })

  useEffect(() => {
    const initialPanel = search[DOCTOR_OPEN_QUERY_PARAM]
    if (!initialPanel) {
      consumedDoctorPanelRef.current = undefined
      return
    }
    if (consumedDoctorPanelRef.current === initialPanel) return
    consumedDoctorPanelRef.current = initialPanel

    void navigate({
      to: location.pathname,
      search: (previous: Record<string, unknown>) => {
        const remaining = { ...previous }
        delete remaining[DOCTOR_OPEN_QUERY_PARAM]
        return remaining
      },
      replace: true
    })
    void DoctorPopup.show({ initialPanel, settingsLayout: true })
  }, [location.pathname, navigate, search])

  const onCheckUpdate = debounce(checkForUpdate, 2000, { leading: true, trailing: false })

  const onOpenWebsite = (url: string) => {
    void openExternalWebsite(url)
  }

  const debug = async () => {
    await ipcApi.request('system.toggle_dev_tools')
  }

  const showEnterprise = async () => {
    onOpenWebsite(
      i18n.language.startsWith('zh') ? 'https://enterprise.cherry-ai.com' : 'https://enterprise.cherryai.com/'
    )
  }

  const currentChannelByVersion =
    [
      { pattern: `-${UpgradeChannel.BETA}.`, channel: UpgradeChannel.BETA },
      { pattern: `-${UpgradeChannel.RC}.`, channel: UpgradeChannel.RC }
    ].find(({ pattern }) => version.includes(pattern))?.channel || UpgradeChannel.LATEST

  const handleTestChannelChange = async (value: UpgradeChannel) => {
    if (testPlan && currentChannelByVersion !== UpgradeChannel.LATEST && value !== currentChannelByVersion) {
      toast.warning(t('settings.general.test_plan.version_channel_not_match'))
    }
    void setTestChannel(value)
    updateAppUpdateState({
      available: false,
      info: null,
      downloaded: false,
      checking: false,
      downloading: false,
      downloadProgress: 0
    })
  }

  const getAvailableTestChannels = () => {
    return [
      {
        tooltip: t('settings.general.test_plan.rc_version_tooltip'),
        label: t('settings.general.test_plan.rc_version'),
        value: UpgradeChannel.RC
      },
      {
        tooltip: t('settings.general.test_plan.beta_version_tooltip'),
        label: t('settings.general.test_plan.beta_version'),
        value: UpgradeChannel.BETA
      }
    ]
  }

  const handleSetTestPlan = (value: boolean) => {
    void setTestPlan(value)
    updateAppUpdateState({
      available: false,
      info: null,
      downloaded: false,
      checking: false,
      downloading: false,
      downloadProgress: 0
    })

    if (value === true) {
      void setTestChannel(getTestChannel())
    }
  }

  const getTestChannel = () => {
    if (testChannel === UpgradeChannel.LATEST) {
      return UpgradeChannel.RC
    }
    return testChannel
  }

  useEffect(() => {
    void (async () => {
      const appInfo = await ipcApi.request('app.get_info')
      setVersion(appInfo.version)
      setIsPortable(appInfo.isPortable)
    })()
  }, [])

  const onOpenDocs = () => {
    const isChinese = i18n.language.startsWith('zh')
    void openExternalWebsite(isChinese ? 'https://cherryai.com.cn/docs' : 'https://cherryai.com/docs')
  }

  const testChannels = getAvailableTestChannels()
  const updateChannelLabel = t('settings.doctor.copy.channel')
  const isUpdateReady = appUpdateState.available && appUpdateState.downloaded && !appUpdateState.downloading
  return (
    <SettingsContentColumn theme={theme}>
      <SettingsPageHeader title={t('settings.about.label')} className="sr-only" />
      <SettingGroup theme={theme} variant="plain" className={cn(settingsFlatGroupClassName, 'mt-0 py-2')}>
        <SettingRow className="gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('settings.about.repository')}
              onClick={() => onOpenWebsite('https://github.com/CherryHQ/cherry-studio')}
              className="relative size-auto shrink-0 rounded-full p-0">
              <span aria-hidden="true">
                {appUpdateState.downloading && appUpdateState.downloadProgress > 0 && (
                  <div className="pointer-events-none absolute -top-0.5 -left-0.5">
                    <CircularProgress
                      value={appUpdateState.downloadProgress}
                      size={APP_LOGO_SIZE + 4}
                      strokeWidth={4}
                      shape="round"
                      className="stroke-transparent"
                      progressClassName="stroke-success"
                    />
                  </div>
                )}
                <LogoAvatar logo={AppLogo} size={APP_LOGO_SIZE} shape="circle" alt="" />
              </span>
            </Button>

            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2">
                <span className="text-lg leading-6 font-semibold text-foreground">Cherry Studio</span>
                {version && (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={t('settings.about.releases.title')}
                    onClick={() => onOpenWebsite('https://github.com/CherryHQ/cherry-studio/releases')}
                    className="min-h-8 px-1">
                    <Badge className="rounded-md border-primary/20 bg-primary/10 px-1.5 text-[11px] font-medium text-primary tabular-nums">
                      v{version}
                    </Badge>
                  </Button>
                )}
              </div>
              <p className="text-sm text-muted-foreground">{t('settings.about.description')}</p>
            </div>
          </div>

          {!isPortable && (
            <Button
              size="sm"
              variant={isUpdateReady ? 'default' : 'outline'}
              loading={appUpdateState.checking}
              onClick={onCheckUpdate}
              disabled={appUpdateState.downloading}
              className={cn(
                'ml-auto min-h-8 shrink-0',
                isUpdateReady &&
                  'bg-success text-primary-foreground hover:bg-success/90 dark:bg-success dark:text-primary-foreground dark:hover:bg-success/90'
              )}>
              {appUpdateState.downloading
                ? t('settings.about.downloading')
                : appUpdateState.available
                  ? t('settings.about.checkUpdate.available')
                  : t('settings.about.checkUpdate.label')}
            </Button>
          )}
        </SettingRow>
      </SettingGroup>

      {appUpdateState.info && appUpdateState.available && (
        <SettingGroup theme={theme} variant="plain" className={cn(settingsFlatGroupClassName, 'mt-6')}>
          <SettingTitle role="heading" aria-level={2} className="justify-start gap-2.5">
            {t('settings.about.updateAvailable', { version: appUpdateState.info.version })}
            <IndicatorLight color="var(--success)" />
          </SettingTitle>
          <SettingDivider className={settingsFlatDividerClassName} />
          <UpgradeReleaseNotes releaseInfo={appUpdateState.info} />
          <SettingDivider className={settingsFlatDividerClassName} />
        </SettingGroup>
      )}

      {!isPortable && (
        <SettingGroup theme={theme} variant="plain" className={cn(settingsFlatGroupClassName, 'mt-6')}>
          <SettingTitle role="heading" aria-level={2}>
            {t('settings.about.updateSettings')}
          </SettingTitle>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow id="setting-about-auto-check-update" className="scroll-mt-6">
            <SettingRowTitle>{t('settings.general.auto_check_update.title')}</SettingRowTitle>
            <Switch
              className="ml-auto shrink-0"
              aria-label={t('settings.general.auto_check_update.title')}
              checked={autoCheckUpdate}
              onCheckedChange={setAutoCheckUpdate}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow>
            <SettingRowTitle>
              {t('settings.general.test_plan.title')}
              <HelpTooltip content={t('settings.general.test_plan.tooltip')} placement="right" />
            </SettingRowTitle>
            <Switch
              className="ml-auto shrink-0"
              aria-label={t('settings.general.test_plan.title')}
              checked={testPlan}
              onCheckedChange={handleSetTestPlan}
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
          <SettingRow>
            <SettingRowTitle className={testPlan ? undefined : 'text-foreground-disabled'}>
              {updateChannelLabel}
            </SettingRowTitle>
            <SegmentedControl<UpgradeChannel>
              aria-label={updateChannelLabel}
              className="ml-auto"
              value={testPlan ? getTestChannel() : testChannel}
              disabled={!testPlan}
              onValueChange={handleTestChannelChange}
              options={testChannels.map((option) => ({
                value: option.value,
                label: (
                  <Tooltip content={option.tooltip}>
                    <span>{option.label}</span>
                  </Tooltip>
                )
              }))}
              size="sm"
            />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
        </SettingGroup>
      )}

      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('common.help')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <AboutActionRow
          icon={BookOpen}
          title={t('docs.title')}
          actionLabel={t('settings.about.website.button')}
          onAction={onOpenDocs}
        />
        <AboutActionRow
          icon={Rss}
          title={t('settings.about.releases.title')}
          actionLabel={t('settings.about.releases.button')}
          onAction={showReleases}
        />
        <AboutActionRow
          icon={Globe}
          title={t('settings.about.website.title')}
          actionLabel={t('settings.about.website.button')}
          onAction={() =>
            onOpenWebsite(i18n.language.startsWith('zh') ? 'https://cherryai.com.cn' : 'https://cherryai.com')
          }
        />
        <AboutActionRow
          icon={Github}
          title={t('settings.about.repository.title')}
          actionLabel={t('settings.about.repository.button')}
          onAction={() => onOpenWebsite('https://github.com/CherryHQ/cherry-studio')}
        />
        <AboutActionRow
          icon={MessageSquareText}
          title={t('settings.about.feedback.title')}
          actionLabel={t('settings.about.feedback.button')}
          onAction={() => setFeedbackOpen(true)}
        />
        <AboutActionRow
          icon={Building2}
          title={t('settings.about.enterprise.title')}
          actionLabel={t('settings.about.website.button')}
          onAction={showEnterprise}
        />
      </SettingGroup>

      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.general.sections.developer')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <AboutActionRow
          id="setting-about-debug-tools"
          icon={Bug}
          title={t('settings.about.debug.title')}
          actionLabel={t('settings.about.debug.open')}
          onAction={debug}
        />
        <AboutActionRow
          id="setting-about-sandbox"
          icon={Box}
          title={t('settings.about.sandbox.title')}
          actionLabel={t('common.open')}
          onAction={() => setSandboxOpen(true)}
        />
      </SettingGroup>
      <SandboxDialog open={sandboxOpen} onOpenChange={setSandboxOpen} />
      <FeedbackDialog open={feedbackOpen} onOpenChange={setFeedbackOpen} settingsLayout />
    </SettingsContentColumn>
  )
}

function AboutActionRow({
  actionLabel,
  icon: Icon,
  id,
  onAction,
  title
}: {
  actionLabel: string
  icon: LucideIcon
  id?: string
  onAction: () => void | Promise<void>
  title: string
}) {
  const titleId = useId()
  return (
    <>
      <SettingRow id={id} className={id ? 'scroll-mt-6' : undefined}>
        <SettingRowTitle id={titleId} className="gap-2.5">
          <Icon aria-hidden="true" className="size-4 text-muted-foreground" />
          {title}
        </SettingRowTitle>
        <Button
          size="sm"
          variant="outline"
          aria-describedby={titleId}
          className="ml-auto min-h-8 border-border-subtle text-muted-foreground hover:text-foreground focus-visible:text-foreground"
          onClick={() => void onAction()}>
          {actionLabel}
        </Button>
      </SettingRow>
      <SettingDivider className={settingsFlatDividerClassName} />
    </>
  )
}

export default AboutSettings
