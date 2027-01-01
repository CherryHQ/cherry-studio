import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  ScrollArea
} from '@cherrystudio/ui'
import { SettingDivider, SettingRow } from '@renderer/components/SettingsPrimitives'
import { useProviders } from '@renderer/hooks/useProvider'
import { getSidebarIconLabelKey } from '@renderer/i18n/label'
import { appLanguageOptions } from '@renderer/i18n/languages'
import { getProviderDisplayName, getProviderDisplayNameById } from '@renderer/utils/naming'
import { providerOrderSyncKey } from '@shared/data/preference/providerOrderSync'
import type { PreferenceSyncConflict, ResolvePreferenceSyncConflict } from '@shared/ipc/schemas/preferenceSync'

const settingLabels = {
  'app.language': 'settings.general.interface_language',
  'ui.theme_mode': 'settings.theme.title',
  'ui.navbar.position': 'settings.data.sync.navigation_position',
  'ui.sidebar_shortcut': 'sidebar.navigation_mode.sidebar',
  'provider_order/custom': 'settings.data.sync.provider_order',
  'ui.tabs.connected': 'settings.labs.tab_style',
  'topic.tab.show': 'navbar.show_sidebar',
  'chat.code.show_line_numbers': 'chat.settings.show_line_numbers',
  'chat.input.show_estimated_tokens': 'settings.messages.input.show_estimated_tokens',
  'chat.message.show_divider': 'settings.data.sync.message_divider',
  'chat.message.show_outline': 'settings.messages.show_message_outline',
  'chat.web_search.compression.cutoff_limit': 'settings.tool.websearch.compression.cutoff.limit.label',
  'chat.web_search.compression.method': 'settings.tool.websearch.compression.method.label',
  'chat.web_search.max_results': 'settings.tool.websearch.search_max_result.label'
} as const satisfies Record<PreferenceSyncConflict['key'], string>

const valueLabels = new Map([
  ['light', 'settings.theme.light'],
  ['dark', 'settings.theme.dark'],
  ['system', 'settings.theme.system'],
  ['left', 'settings.data.sync.navigation_left'],
  ['top', 'settings.data.sync.navigation_top'],
  ['none', 'settings.tool.websearch.compression.method.none'],
  ['cutoff', 'settings.tool.websearch.compression.method.cutoff']
] as const)

export default function PreferenceConflictReview({
  conflicts,
  onResolve
}: {
  conflicts?: PreferenceSyncConflict[]
  onResolve: (choice: ResolvePreferenceSyncConflict) => Promise<unknown>
}) {
  const { t, i18n } = useTranslation()
  const [review, setReview] = useState<PreferenceSyncConflict[]>()
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const hasProviderOrder = [...(conflicts ?? []), ...(review ?? [])].some(
    (conflict) => conflict.key === providerOrderSyncKey.value
  )
  const { providers } = useProviders(undefined, { enabled: hasProviderOrder })
  const providerNames = new Map(
    providers.map((provider) => [provider.id, getProviderDisplayName(provider) || provider.id])
  )
  const title = t('settings.data.sync.review_preferences')
  const current = new Map(conflicts?.map((conflict) => [conflict.key, conflict.version]))
  const stale = review?.some(({ key, version }) => current.get(key) !== version)

  function displayValue(key: PreferenceSyncConflict['key'], value: PreferenceSyncConflict['local']) {
    if (key === 'app.language') {
      return value === null
        ? t('common.default')
        : (appLanguageOptions.find(({ value: code }) => code === value)?.label ?? value)
    }
    if (key === 'ui.tabs.connected') {
      return t(value ? 'settings.labs.tab_style.connected' : 'settings.labs.tab_style.floating')
    }
    if (typeof value === 'boolean') return t(value ? 'common.enabled' : 'common.disabled')
    if (typeof value === 'number') return value.toLocaleString(i18n.language)
    if (Array.isArray(value)) {
      if (!value.length) return t('common.none')
      const names =
        key === providerOrderSyncKey.value
          ? (value as string[]).map((id) => providerNames.get(id) ?? getProviderDisplayNameById(id))
          : (value as Parameters<typeof getSidebarIconLabelKey>[0][]).map((id) => t(getSidebarIconLabelKey(id)))
      return new Intl.ListFormat(i18n.language, { type: 'unit' }).format(names)
    }
    const label = valueLabels.get(value as Parameters<typeof valueLabels.get>[0])
    return label ? t(label) : value
  }

  async function resolve(item: PreferenceSyncConflict, choice: ResolvePreferenceSyncConflict['choice']) {
    if (saving || current.get(item.key) !== item.version) return
    setSaving(true)
    setFailed(false)
    try {
      await onResolve({ key: item.key, version: item.version, choice })
      setReview((items) => {
        const remaining = items?.filter(({ key }) => key !== item.key)
        return remaining?.length ? remaining : undefined
      })
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }

  if (!conflicts?.length && !review) return null
  return (
    <>
      {conflicts?.length ? (
        <>
          <SettingRow className="justify-end">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setFailed(false)
                setReview(conflicts)
              }}>
              {title}
            </Button>
          </SettingRow>
          <SettingDivider />
        </>
      ) : null}
      <Dialog open={Boolean(review)} onOpenChange={(open) => !open && !saving && setReview(undefined)}>
        <DialogContent showCloseButton={!saving}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{t('settings.models.sync_conflict.description')}</DialogDescription>
          </DialogHeader>
          {failed && (
            <p role="alert" className="text-sm text-destructive">
              {t('library.config.sync_review.failed')}
            </p>
          )}
          {stale && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={() => {
                setFailed(false)
                setReview(conflicts?.length ? conflicts : undefined)
              }}>
              {t('common.refresh')}
            </Button>
          )}
          <ScrollArea className="max-h-[55vh]" contentProps={{ className: 'p-[3px]' }}>
            <ul className="space-y-3 text-sm">
              {review?.map((item) => {
                const label = t(settingLabels[item.key])
                const disabled = saving || current.get(item.key) !== item.version
                return (
                  <li key={item.key} className="space-y-2">
                    <h3 className="font-medium">{label}</h3>
                    <dl className="grid grid-cols-2 gap-2">
                      <div className="min-w-0">
                        <dt className="text-xs text-muted-foreground">{t('settings.models.sync_conflict.local')}</dt>
                        <dd className="break-words">{displayValue(item.key, item.local)}</dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="text-xs text-muted-foreground">{t('settings.models.sync_conflict.remote')}</dt>
                        <dd className="break-words">{displayValue(item.key, item.remote)}</dd>
                      </div>
                    </dl>
                    <div className="flex flex-wrap justify-end gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={disabled}
                        onClick={() => void resolve(item, 'local')}>
                        {t('settings.models.sync_conflict.keep_local')}
                      </Button>
                      <Button type="button" size="sm" disabled={disabled} onClick={() => void resolve(item, 'remote')}>
                        {t('settings.models.sync_conflict.use_remote')}
                      </Button>
                    </div>
                  </li>
                )
              })}
            </ul>
          </ScrollArea>
        </DialogContent>
      </Dialog>
    </>
  )
}
