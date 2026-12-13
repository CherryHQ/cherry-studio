import type { TFunction } from 'i18next'

import type { CherryCloudAccountPlans } from '@shared/ipc/schemas/cherryCloud'

export type CherryCloudEntitlement = CherryCloudAccountPlans['entitlements'][number]
export type CherryCloudQuotaWindow = CherryCloudEntitlement['quota_pools'][number]['windows'][number]

/**
 * Share of the limit not yet used by settled requests; reservations of requests still running are
 * left out so the figure does not jump while they settle. Rounded down to two decimals, so a window
 * that has been used never reads as full.
 */
export function getQuotaRemainingPercent(window: CherryCloudQuotaWindow): number {
  if (window.limit_units <= 0) return 0
  const remainingUnits = Math.max(0, window.limit_units - window.used_units)
  const basisPoints = (BigInt(remainingUnits) * 10_000n) / BigInt(window.limit_units)
  return Number(basisPoints) / 100
}

/** Whole percent, rounded down so a used window never reads as full. */
export function formatQuotaPercent(percent: number): string {
  return String(Math.floor(percent))
}

/** The tightest window decides how much of the plan is left. */
export function getLowestRemainingPercent(entitlement: CherryCloudEntitlement): number | undefined {
  const percents = entitlement.quota_pools.flatMap((pool) => pool.windows.map(getQuotaRemainingPercent))
  return percents.length > 0 ? Math.min(...percents) : undefined
}

/** When the window's quota comes back on its own; a paid subscription month only renews after payment. */
export function getQuotaRecoveryTime(window: CherryCloudQuotaWindow): string | undefined {
  return window.next_recovery_at
}

export function getQuotaWindowLabel(window: CherryCloudQuotaWindow, t: TFunction): string {
  if (window.window_type === 'subscription_month') return t('settings.subscription.limit_subscription_month')
  if (window.window_type === 'calendar_day') return t('settings.subscription.limit_daily')
  if (window.duration_seconds === 7 * 24 * 60 * 60) return t('settings.subscription.limit_weekly')
  if (window.duration_seconds % (24 * 60 * 60) === 0) {
    return t('settings.subscription.limit_days', { count: window.duration_seconds / (24 * 60 * 60) })
  }
  return t('settings.subscription.limit_hours', { count: Math.max(1, Math.round(window.duration_seconds / 3600)) })
}

/** The line under a quota window, worded as the web account page words it. */
export function getQuotaWindowNote(window: CherryCloudQuotaWindow, t: TFunction, language: string): string {
  const format = (value: string) =>
    new Intl.DateTimeFormat(language, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date(value))
  if (window.window_type === 'subscription_month') {
    return window.period_end
      ? t('settings.subscription.subscription_month_ends', { time: format(window.period_end) })
      : t('settings.subscription.subscription_month_period')
  }
  if (window.window_type === 'calendar_day') return t('settings.subscription.daily_reset')
  if (window.next_recovery_at)
    return t('settings.subscription.next_recovery', { time: format(window.next_recovery_at) })
  return t('settings.subscription.no_recovery')
}
