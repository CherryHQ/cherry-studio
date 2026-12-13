import { type FC, Fragment } from 'react'
import { useTranslation } from 'react-i18next'

import { HelpTooltip, InputNumber, Switch } from '@cherrystudio/ui'
import { useMultiplePreferences } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { useTheme } from '@renderer/hooks/useTheme'
import {
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsFlatGroupClassName
} from '@renderer/pages/settings/settingsStyles'
import { toast } from '@renderer/services/toast'
import type { NotificationSource } from '@renderer/types/notification'
import { cn } from '@renderer/utils/style'

const logger = loggerService.withContext('NotificationSettings')

const NotificationSettings: FC = () => {
  const { t } = useTranslation()
  const categoryLabels = {
    system: t('notification.center.system'),
    usage: t('notification.center.usage'),
    official: t('notification.center.official')
  }
  const { theme } = useTheme()

  const [notificationSettings, setNotificationSettings] = useMultiplePreferences({
    assistant: 'app.notification.assistant.enabled',
    approval: 'app.notification.approval.enabled',
    'scheduled-task': 'app.notification.scheduled_task.enabled',
    backup: 'app.notification.backup.enabled',
    knowledge: 'app.notification.knowledge.enabled',
    update: 'app.notification.update.enabled',
    'mini-app': 'app.notification.mini_app.enabled',
    system: 'app.notification.center.system.enabled',
    usage: 'app.notification.center.usage.enabled',
    official: 'app.notification.center.official.enabled',
    usagePopups: 'app.notification.usage.os.enabled',
    completionSound: 'app.notification.completion_sound.enabled',
    budget: 'app.notification.daily_budget.tokens',
    threshold: 'app.notification.daily_budget.threshold'
  })

  const budgetEnabled = notificationSettings.budget > 0

  const saveSettings = (values: Partial<typeof notificationSettings>) =>
    setNotificationSettings(values).catch((error) => {
      logger.error('Failed to save notification settings', error as Error)
      toast.error(t('common.error'))
    })

  const handleNotificationChange = (type: NotificationSource | 'approval' | 'scheduled-task', value: boolean) => {
    void saveSettings({ [type]: value })
  }

  return (
    <SettingsContentColumn theme={theme}>
      <SettingsPageHeader
        title={t('settings.notification.title')}
        description={t('settings.notification.description')}
        className="mb-5"
      />
      <SettingGroup theme={theme} variant="plain" className={cn(settingsFlatGroupClassName, 'mt-6')}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.notification.center')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        {(['system', 'usage', 'official'] as const).map((category) => (
          <Fragment key={category}>
            <SettingRow id={`setting-notifications-${category}-center`} className="scroll-mt-6">
              <SettingRowTitle>{categoryLabels[category]}</SettingRowTitle>
              <Switch
                aria-label={categoryLabels[category]}
                checked={notificationSettings[category]}
                onCheckedChange={(value) => void saveSettings({ [category]: value })}
              />
            </SettingRow>
            <SettingDivider className={settingsFlatDividerClassName} />
          </Fragment>
        ))}
        <SettingRow id="setting-notifications-completion-sound" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.notification.completion_sound')}</SettingRowTitle>
          <Switch
            aria-label={t('settings.notification.completion_sound')}
            checked={notificationSettings.completionSound}
            onCheckedChange={(value) => void saveSettings({ completionSound: value })}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('notification.center.usage')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-notifications-daily-budget" className="scroll-mt-6">
          <SettingRowTitle className="gap-1">
            <span>{t('settings.notification.daily_budget')}</span>
            <HelpTooltip content={t('settings.notification.daily_budget_hint')} placement="right" />
          </SettingRowTitle>
          <div className={cn('relative', settingsControlClasses.compact)}>
            <InputNumber
              className="h-8 w-full pr-7 text-right"
              aria-label={`${t('settings.notification.daily_budget')} (k)`}
              value={notificationSettings.budget ? notificationSettings.budget / 1000 : null}
              min={0}
              max={Number.MAX_SAFE_INTEGER / 1000}
              step={0.1}
              onBlur={(value) => {
                const budget = Math.round((value ?? 0) * 1000)
                if (!Number.isSafeInteger(budget) || budget < 0) return
                return saveSettings({ budget })
              }}
            />
            <span
              className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-sm text-muted-foreground"
              aria-hidden="true">
              k
            </span>
          </div>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-notifications-daily-threshold" className="scroll-mt-6">
          <SettingRowTitle className={budgetEnabled ? undefined : 'text-muted-foreground'}>
            {t('settings.notification.daily_threshold')}
          </SettingRowTitle>
          <InputNumber
            className={cn(settingsControlClasses.compact, 'h-8 text-right')}
            disabled={!budgetEnabled}
            aria-label={t('settings.notification.daily_threshold')}
            value={notificationSettings.threshold}
            min={1}
            max={100}
            step={1}
            onBlur={(value) => {
              const threshold = value ?? 80
              if (!Number.isInteger(threshold) || threshold < 1 || threshold > 100) return
              return saveSettings({ threshold })
            }}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
      <SettingGroup theme={theme} variant="plain" className={settingsFlatGroupClassName}>
        <SettingTitle role="heading" aria-level={2}>
          {t('settings.notification.popups')}
        </SettingTitle>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-notifications-system-popups" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.notification.system_popups')}</SettingRowTitle>
          <Switch
            aria-label={t('settings.notification.system_popups')}
            checked={notificationSettings.assistant || notificationSettings.backup || notificationSettings.knowledge}
            onCheckedChange={(value) => void saveSettings({ assistant: value, backup: value, knowledge: value })}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-notifications-assistant-notification" className="scroll-mt-6">
          <SettingRowTitle>
            <span>{t('settings.notification.assistant')}</span>
            <HelpTooltip content={t('notification.tip')} placement="right" />
          </SettingRowTitle>
          <Switch
            aria-label={t('settings.notification.assistant')}
            checked={notificationSettings.assistant}
            onCheckedChange={(v) => handleNotificationChange('assistant', v)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-notifications-approval-notification" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.notification.approval')}</SettingRowTitle>
          <Switch
            aria-label={t('settings.notification.approval')}
            checked={notificationSettings.approval}
            onCheckedChange={(v) => handleNotificationChange('approval', v)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-notifications-scheduled-task-notification" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.notification.scheduled_task')}</SettingRowTitle>
          <Switch
            aria-label={t('settings.notification.scheduled_task')}
            checked={notificationSettings['scheduled-task']}
            onCheckedChange={(v) => handleNotificationChange('scheduled-task', v)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-notifications-backup-notification" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.notification.backup')}</SettingRowTitle>
          <Switch
            aria-label={t('settings.notification.backup')}
            checked={notificationSettings.backup}
            onCheckedChange={(v) => handleNotificationChange('backup', v)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-notifications-knowledge-embed-notification" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.notification.knowledge_embed')}</SettingRowTitle>
          <Switch
            aria-label={t('settings.notification.knowledge_embed')}
            checked={notificationSettings.knowledge}
            onCheckedChange={(v) => handleNotificationChange('knowledge', v)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-notifications-usage-popups" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.notification.usage_popups')}</SettingRowTitle>
          <Switch
            aria-label={t('settings.notification.usage_popups')}
            checked={notificationSettings.usagePopups}
            onCheckedChange={(value) => void saveSettings({ usagePopups: value })}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-notifications-update-notification" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.notification.update')}</SettingRowTitle>
          <Switch
            aria-label={t('settings.notification.update')}
            checked={notificationSettings.update}
            onCheckedChange={(v) => handleNotificationChange('update', v)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow id="setting-notifications-mini-app-notification" className="scroll-mt-6">
          <SettingRowTitle>{t('settings.notification.mini_app')}</SettingRowTitle>
          <Switch
            aria-label={t('settings.notification.mini_app')}
            checked={notificationSettings['mini-app']}
            onCheckedChange={(v) => handleNotificationChange('mini-app', v)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
    </SettingsContentColumn>
  )
}

export default NotificationSettings
