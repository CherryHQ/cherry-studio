import { useTranslation } from 'react-i18next'

import { AccountSignOutButton } from '@renderer/components/AccountSignOutButton'
import { SettingsContentColumn } from '@renderer/components/SettingsPrimitives'
import { UserProfileEditor } from '@renderer/components/UserProfileEditor'

import { SubscriptionSettings } from './SubscriptionSettings'

export function ProfileSettings() {
  const { t } = useTranslation()

  return (
    <SettingsContentColumn>
      <h1 className="sr-only">{t('settings.profile.title')}</h1>
      <div className="space-y-6">
        <div id="setting-profile-profile">
          <UserProfileEditor />
        </div>
        <SubscriptionSettings />
        <AccountSignOutButton />
      </div>
    </SettingsContentColumn>
  )
}
