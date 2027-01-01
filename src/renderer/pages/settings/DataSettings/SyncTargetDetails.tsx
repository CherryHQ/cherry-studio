import { useTranslation } from 'react-i18next'

import type { OfficialSyncTarget } from '@shared/data/preference/officialSyncSchemas'
import type { SelfHostedSyncTarget } from '@shared/data/preference/selfHostedSyncSchemas'

export default function SyncTargetDetails({ target }: { target: SelfHostedSyncTarget | OfficialSyncTarget }) {
  const { t } = useTranslation()
  const details = [
    [t('settings.data.sync.server'), target.origin],
    'mode' in target
      ? [t('settings.data.sync.official_account'), target.accountId]
      : [t('settings.data.sync.instance'), target.instanceId],
    [t('settings.data.sync.space'), target.spaceId],
    [t('settings.data.sync.device'), target.deviceId]
  ]

  return (
    <dl className="grid grid-cols-[minmax(5rem,max-content)_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2 text-sm">
      {details.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd dir="ltr" className="m-0 text-start font-mono text-xs wrap-anywhere">
            {value}
          </dd>
        </div>
      ))}
    </dl>
  )
}
