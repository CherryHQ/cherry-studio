import { useLocation, useNavigate, useSearch } from '@tanstack/react-router'
import { debounce } from 'es-toolkit/compat'
import {
  ArrowUpRight,
  BookOpen,
  Building2,
  ChevronRight,
  Github,
  Globe,
  type LucideIcon,
  MessageSquareText,
  Rss,
  Scale
} from 'lucide-react'
import type { FC } from 'react'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Badge,
  Button,
  CircularProgress,
  HelpTooltip,
  ScrollArea,
  SegmentedControl,
  Switch,
  Tooltip
} from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import AppLogo from '@renderer/assets/images/logo.png'
import { DoctorPopup } from '@renderer/components/doctor'
import { EditionComparisonTable } from '@renderer/components/EditionComparisonTable'
import FeedbackDialog from '@renderer/components/feedback/FeedbackDialog'
import LogoAvatar from '@renderer/components/icons/LogoAvatar'
import ContentPopup from '@renderer/components/popups/ContentPopup'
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
import { useAppEdition } from '@renderer/hooks/useAppEdition'
import { useAppUpdateState } from '@renderer/hooks/useAppUpdateState'
import { useOpenReleaseNotes } from '@renderer/hooks/useOpenReleaseNotes'
import { useTheme } from '@renderer/hooks/useTheme'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import { getEditionLabelKey } from '@renderer/utils/editionInfo'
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
  const updateNotesId = useId()
  const { t } = useTranslation()
  const { theme } = useTheme()
  const appEdition = useAppEdition()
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

  const showEnterprise = async () => {
    onOpenWebsite(
      i18n.language.startsWith('zh') ? 'https://enterprise.cherryai.com.cn/' : 'https://enterprise.cherryai.com/'
    )
  }

  const showEditionsComparison = async () => {
    onOpenWebsite(
      i18n.language.startsWith('zh')
        ? 'https://cherryai.com.cn/docs/zh-cn/contact-us/editions-comparison/'
        : 'https://cherryai.com/docs/en/contact-us/editions-comparison/'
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

  const onCompareEditions = () => {
    void ContentPopup.show({
      title: t('settings.about.edition.compare.title'),
      content: (
        <div className="max-h-[calc(100dvh-10rem)] overflow-y-auto pr-1">
          <EditionComparisonTable />
        </div>
      ),
      width: 720
    })
  }

  const onOpenBackupSettings = () => {
    void navigate({ to: '/settings/data' })
  }

  const testChannels = getAvailableTestChannels()
  const updateChannelLabel = t('settings.about.updateChannel')
  const isUpdateReady = appUpdateState.available && appUpdateState.downloaded && !appUpdateState.downloading
  return (
    <SettingsContentColumn theme={theme}>
      <SettingsPageHeader title={t('settings.about.label')} className="sr-only" />
      <SettingGroup theme={theme} variant="plain" className={cn(settingsFlatGroupClassName, 'mt-0 py-2')}>
        <SettingRow className="gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className="relative flex shrink-0">
              <Button
                variant="ghost"
                size="icon"
                aria-label={t('settings.about.repository')}
                onClick={() => onOpenWebsite('https://github.com/CherryHQ/cherry-studio')}
                className="size-auto rounded-full p-0">
                <LogoAvatar logo={AppLogo} size={APP_LOGO_SIZE} shape="circle" alt="" />
              </Button>
              {appUpdateState.downloading && appUpdateState.downloadProgress > 0 && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 flex items-center justify-center">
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
            </div>

            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2">
                <span className="text-lg leading-6 font-semibold text-foreground">Cherry Studio</span>
                {version && (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`${t('settings.about.releases.title')} · v${version}`}
                    onClick={() => onOpenWebsite('https://github.com/CherryHQ/cherry-studio/releases')}
                    className="min-h-8 px-1">
                    <Badge className="rounded-md bg-muted px-1.5 text-[11px] font-medium text-muted-foreground tabular-nums">
                      v{version}
                    </Badge>
                  </Button>
                )}
              </div>
              <p className="text-sm text-muted-foreground">{t('settings.about.description')}</p>
            </div>
          </div>
        </SettingRow>
      </SettingGroup>

      {(!isPortable || (appUpdateState.info && appUpdateState.available)) && (
        <SettingGroup theme={theme} variant="plain" className={cn(settingsFlatGroupClassName, 'mt-6')}>
          <SettingRow>
            <SettingTitle role="heading" aria-level={2}>
              {t('settings.about.updateSettings')}
            </SettingTitle>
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
          <SettingDivider className={settingsFlatDividerClassName} />
          {appUpdateState.info && appUpdateState.available && (
            <>
              <div className="mt-3 space-y-2">
                <SettingTitle id={updateNotesId} role="heading" aria-level={3}>
                  {t('settings.about.updateNotes')}
                </SettingTitle>
                <ScrollArea
                  className="max-h-96"
                  contentProps={{ className: 'pe-3' }}
                  viewportProps={{ role: 'region', 'aria-labelledby': updateNotesId, tabIndex: 0 }}>
                  <UpgradeReleaseNotes releaseInfo={appUpdateState.info} showVersion />
                </ScrollArea>
              </div>
              <SettingDivider className={settingsFlatDividerClassName} />
            </>
          )}
          {!isPortable && (
            <>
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
              {testPlan && (
                <>
                  <SettingRow>
                    <SettingRowTitle>{updateChannelLabel}</SettingRowTitle>
                    <SegmentedControl<UpgradeChannel>
                      aria-label={updateChannelLabel}
                      className="ml-auto"
                      value={getTestChannel()}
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
                </>
              )}
            </>
          )}
        </SettingGroup>
      )}

      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingRow id="setting-about-edition" className="scroll-mt-6">
          <SettingTitle role="heading" aria-level={2}>
            {t('settings.about.edition.label')}
          </SettingTitle>
          <Button
            size="sm"
            variant="outline"
            className="ml-auto min-h-8 shrink-0"
            onClick={onCompareEditions}
            aria-label={t('settings.about.edition.compare.action')}>
            {t('settings.about.edition.compare.action')}
          </Button>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <div className="flex min-w-0 flex-col gap-1">
            <SettingRowTitle>
              {t('settings.about.edition.current', {
                edition: t(getEditionLabelKey(appEdition))
              })}
            </SettingRowTitle>
            <p className="text-[13px] leading-5 text-muted-foreground">{t('settings.about.edition.currentNote')}</p>
            <p className="text-[13px] leading-5 text-muted-foreground">
              {t(
                isPortable
                  ? 'settings.about.edition.switchPortableWarning'
                  : 'settings.about.edition.switchCrossWarning'
              )}
            </p>
            <p className="text-[13px] leading-5 text-muted-foreground">
              {t('settings.about.edition.switchBackupHint')}
            </p>
          </div>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <AboutActionRow
          icon={Globe}
          title={t('settings.data.data.backup_restore')}
          actionLabel={t('settings.general.backup.button')}
          onAction={onOpenBackupSettings}
        />
      </SettingGroup>

      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('common.help')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <AboutLinkRow icon={Rss} title={t('settings.about.releases.title')} onAction={showReleases} internal />
        <AboutLinkRow icon={BookOpen} title={t('docs.title')} onAction={onOpenDocs} />
        <AboutLinkRow
          icon={Globe}
          title={t('settings.about.website.title')}
          onAction={() =>
            onOpenWebsite(i18n.language.startsWith('zh') ? 'https://cherryai.com.cn' : 'https://cherryai.com')
          }
        />
        <AboutLinkRow
          icon={Github}
          title={t('settings.about.repository.title')}
          onAction={() => onOpenWebsite('https://github.com/CherryHQ/cherry-studio')}
        />
        <AboutLinkRow icon={Building2} title={t('settings.about.enterprise.title')} onAction={showEnterprise} />
        <AboutLinkRow icon={Scale} title={t('settings.about.editions.title')} onAction={showEditionsComparison} />
        <AboutActionRow
          icon={MessageSquareText}
          title={t('settings.about.feedback.title')}
          actionLabel={t('settings.about.feedback.button')}
          onAction={() => setFeedbackOpen(true)}
        />
      </SettingGroup>

      <FeedbackDialog open={feedbackOpen} onOpenChange={setFeedbackOpen} settingsLayout />
    </SettingsContentColumn>
  )
}

function AboutLinkRow({
  icon: Icon,
  internal,
  onAction,
  title
}: {
  icon: LucideIcon
  internal?: boolean
  onAction: () => void | Promise<void>
  title: string
}) {
  const EndIcon = internal ? ChevronRight : ArrowUpRight
  return (
    <>
      <Button
        variant="ghost"
        className="min-h-8 w-full cursor-pointer justify-between gap-3 px-0 text-start whitespace-normal hover:bg-transparent focus-visible:bg-transparent"
        onClick={() => void onAction()}>
        <span className="flex min-w-0 items-center gap-2.5 text-[13.5px] leading-5">
          <Icon aria-hidden="true" className="lucide-custom size-4 text-muted-foreground" />
          {title}
        </span>
        <EndIcon aria-hidden="true" className="lucide-custom size-4 text-muted-foreground" />
      </Button>
      <SettingDivider className={settingsFlatDividerClassName} />
    </>
  )
}

function AboutActionRow({
  actionLabel,
  icon: Icon,
  onAction,
  title
}: {
  actionLabel: string
  icon: LucideIcon
  onAction: () => void | Promise<void>
  title: string
}) {
  const titleId = useId()
  return (
    <>
      <SettingRow>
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
