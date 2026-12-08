import { ExternalLink, RefreshCw } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Skeleton } from '@cherrystudio/ui'
import { CherryCloudQuotaUsage } from '@renderer/components/CherryCloudQuotaUsage'
import { SettingGroup } from '@renderer/components/SettingsPrimitives'
import { useCherryCloudPlans } from '@renderer/hooks/useCherryCloudPlans'
import { openCherryCloudAccountPortal, openCherryCloudFaq } from '@renderer/services/cherryCloudAccountPortal'
import { startCherryCloudSubscription } from '@renderer/services/cherryCloudSubscription'

export function SubscriptionSettings() {
  const { t } = useTranslation()
  const {
    session: { status, loadState, reload, login, cancelLogin, isAuthorizing, isCancellingLogin },
    plansQuery: { data: plans, error, isLoading: loading, mutate },
    activePaid,
    upcomingPaid,
    isPlansReady
  } = useCherryCloudPlans()
  const paidPlan = activePaid ?? upcomingPaid
  const failed = Boolean(error) || (!loading && !isPlansReady)

  const availablePlan = useMemo(() => plans?.available_plans.find((item) => !item.is_free), [plans])
  const header = (
    <div className="flex items-center justify-between gap-4">
      <h3 className="text-[15px] font-semibold">{t('settings.subscription.title')}</h3>
      <button
        type="button"
        className="cursor-pointer border-0 bg-transparent p-0 text-[13px] text-link hover:underline"
        onClick={() => void openCherryCloudFaq()}>
        {t('settings.subscription.faq')}
      </button>
    </div>
  )

  if (status?.phase !== 'signed-in') {
    // Placeholders until the first status arrives, so a signed-in user never sees the sign-in prompt flash.
    const statusPending = !status && loadState === 'loading'
    // A failed status request is not a signed-out state: offer a retry and keep the signed-in
    // context instead of pushing the user to sign in again.
    const statusFailed = !status && loadState === 'error'
    return (
      <div className="space-y-6">
        {header}
        <SettingGroup className="mt-0">
          <div className="flex items-center justify-between gap-4">
            {statusPending ? (
              <>
                <div className="min-w-0 flex-1" aria-busy="true">
                  <div className="flex h-5 items-center">
                    <Skeleton className="h-3.5 w-24" />
                  </div>
                  <div className="mt-1 flex h-4 items-center">
                    <Skeleton className="h-3 w-64 max-w-full" />
                  </div>
                </div>
                <Skeleton className="h-7 w-16" />
              </>
            ) : statusFailed ? (
              <>
                <div className="min-w-0">
                  <p className="text-sm font-medium text-destructive">
                    {t('settings.subscription.status_load_failed')}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t('settings.subscription.status_load_failed_hint')}
                  </p>
                </div>
                <Button variant="outline" size="sm" onClick={() => void reload()}>
                  <RefreshCw />
                  {t('common.retry')}
                </Button>
              </>
            ) : (
              <>
                <div className="min-w-0">
                  <p className="text-sm font-medium">{t('settings.subscription.signed_out')}</p>
                  <p className="mt-1 text-xs text-muted-foreground">{t('settings.subscription.sign_in_hint')}</p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {isAuthorizing && (
                    <Button variant="ghost" size="sm" disabled={isCancellingLogin} onClick={() => void cancelLogin()}>
                      {t('common.cancel')}
                    </Button>
                  )}
                  <Button variant="outline" size="sm" loading={isAuthorizing} onClick={() => void login()}>
                    {t(isAuthorizing ? 'settings.provider.cherry_cloud.signing_in' : 'settings.subscription.sign_in')}
                  </Button>
                </div>
              </>
            )}
          </div>
        </SettingGroup>
        <div>
          <h3 className="mb-2 text-sm font-medium">{t('settings.subscription.usage')}</h3>
          <SettingGroup className="mt-0">
            <div className="flex items-center justify-center py-6">
              <div className="flex h-5 items-center text-sm text-muted-foreground">
                {statusPending ? (
                  <Skeleton className="h-3 w-36" />
                ) : statusFailed ? (
                  <span className="text-destructive">{t('settings.subscription.status_load_failed')}</span>
                ) : (
                  t('settings.subscription.sign_in_usage')
                )}
              </div>
            </div>
          </SettingGroup>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {header}
      {/* Last-known paid plans remain manageable; only fresh facts can offer a subscription. */}
      {plans && (isPlansReady || paidPlan) && (
        <SettingGroup className="mt-0">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <p className="text-sm font-medium">
                {paidPlan?.plan.display_name ?? availablePlan?.display_name ?? t('settings.subscription.no_plan')}
                {!activePaid && upcomingPaid && (
                  <span className="ml-2 text-xs font-normal text-muted-foreground">
                    {t('settings.subscription.upcoming')}
                  </span>
                )}
              </p>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                if (!paidPlan) {
                  if (isPlansReady) void startCherryCloudSubscription()
                  return
                }
                void openCherryCloudAccountPortal()
              }}>
              {paidPlan ? t('settings.subscription.manage') : t('settings.subscription.subscribe')}
              <ExternalLink />
            </Button>
          </div>
        </SettingGroup>
      )}
      <div>
        <h3 className="mb-2 text-sm font-medium">{t('settings.subscription.usage')}</h3>
        <SettingGroup className="mt-0">
          {loading ? (
            <p className="py-6 text-center text-sm text-muted-foreground">{t('settings.subscription.loading')}</p>
          ) : failed ? (
            <div className="py-4 text-center">
              <p className="text-sm text-destructive">{t('settings.subscription.load_failed')}</p>
              <Button variant="outline" size="sm" className="mt-3" onClick={() => void mutate()}>
                <RefreshCw />
                {t('common.retry')}
              </Button>
            </div>
          ) : paidPlan?.quota_pools.length ? (
            <CherryCloudQuotaUsage entitlement={paidPlan} />
          ) : (
            <p className="py-6 text-center text-sm text-muted-foreground">
              {paidPlan ? t('settings.subscription.no_quota') : t('settings.subscription.subscribe_hint')}
            </p>
          )}
        </SettingGroup>
      </div>
    </div>
  )
}
