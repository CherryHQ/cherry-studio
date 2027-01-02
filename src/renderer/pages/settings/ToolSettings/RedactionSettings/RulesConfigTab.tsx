import { Download, RefreshCw, Trash2, X } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Badge,
  Button,
  Combobox,
  type ComboboxOption,
  ConfirmDialog,
  HelpTooltip,
  SegmentedControl,
  Switch,
  Tooltip
} from '@cherrystudio/ui'
import { LocalModelDownloadProgress } from '@renderer/components/LocalModelDownloadProgress'
import { SettingDivider, SettingGroup, SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import { useLocalModel } from '@renderer/hooks/useLocalModel'
import { useModels } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import type { useRedactionSettings } from '@renderer/hooks/useRedactionSettings'
import { toast } from '@renderer/services/toast'
import { getProviderDisplayName } from '@renderer/utils/naming'
import { getProviderSearchString, matchesProviderQuery } from '@renderer/utils/providerSearch'
import { cn } from '@renderer/utils/style'
import { LOCAL_REDACTION_BUNDLE_ID } from '@shared/data/presets/localModel'
import type { RedactionFailureMode } from '@shared/data/types/redaction'

import { settingsControlClasses, settingsFlatDividerClassName, settingsFlatGroupClassName } from '../../settingsStyles'
import { RedactionEntryDialog } from './RedactionEntryDialog'
import { layerIndicators, ProviderIcon } from './RedactionIndicators'

type RedactionController = ReturnType<typeof useRedactionSettings>

function Group({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <SettingGroup id={id} variant="plain" className={cn(settingsFlatGroupClassName, 'mt-7')}>
      <h3 className="text-sm font-semibold">{title}</h3>
      <SettingDivider className={settingsFlatDividerClassName} />
      {children}
      <SettingDivider className={settingsFlatDividerClassName} />
    </SettingGroup>
  )
}

function RemoveButton({ label, onClick, loading }: { label: string; onClick: () => void; loading?: boolean }) {
  return (
    <Tooltip content={label} asChild>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="size-8 text-muted-foreground hover:text-destructive"
        loading={loading}
        aria-label={label}
        onClick={onClick}>
        <Trash2 />
      </Button>
    </Tooltip>
  )
}

function DetectionLayers({ controller }: { controller: RedactionController }) {
  const { t } = useTranslation()
  const { settings } = controller
  const localModel = useLocalModel(LOCAL_REDACTION_BUNDLE_ID)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [removing, setRemoving] = useState(false)
  const { status } = localModel

  const download = async () => {
    try {
      await localModel.download()
    } catch {
      toast.error(t('settings.dependencies.localModels.notice.short.downloadFailed'))
    }
  }

  const remove = async () => {
    setRemoving(true)
    try {
      const result = await localModel.remove()
      if (result.removed) {
        toast.success(t('settings.redaction.layers.local_model.model_removed'))
      }
    } catch {
      toast.error(t('common.save_failed'))
    } finally {
      setRemoving(false)
    }
  }

  const modelStates = {
    ready: t('settings.dependencies.localModels.status.ready'),
    not_downloaded: t('settings.redaction.layers.local_model.not_downloaded'),
    error: t('settings.dependencies.localModels.notice.short.downloadFailed'),
    unsupported: t('settings.redaction.layers.local_model.unsupported'),
    downloading: null
  }
  const layers = [
    {
      layer: 'secret',
      key: 'secrets',
      title: t('settings.redaction.layers.secrets.title'),
      description: t('settings.redaction.layers.secrets.desc')
    },
    {
      layer: 'rule',
      key: 'rules',
      title: t('settings.redaction.layers.rules.title'),
      description: t('settings.redaction.layers.rules.desc')
    },
    {
      layer: 'local_model',
      key: 'localModel',
      title: t('settings.redaction.layers.local_model.title'),
      description:
        status === 'unsupported'
          ? t('settings.redaction.layers.local_model.unsupported_hint')
          : status === 'ready'
            ? t('settings.redaction.layers.local_model.desc')
            : t('settings.redaction.layers.local_model.requires_model_hint')
    }
  ] as const

  return (
    <Group id="setting-redaction-layers" title={t('settings.redaction.layers.title')}>
      {layers.map(({ layer, key, title, description }, index) => {
        const { icon: Icon, className } = layerIndicators[layer]
        const isModel = key === 'localModel'
        return (
          <div key={key}>
            {index > 0 && <SettingDivider className={settingsFlatDividerClassName} />}
            <SettingRow className="py-1">
              <div className="flex min-w-0 flex-1 basis-48 items-start gap-3">
                <Icon
                  className={cn('mt-0.5 size-4 shrink-0', settings.enabled ? className : 'text-muted-foreground')}
                  aria-hidden
                />
                <div className="min-w-0 space-y-1">
                  <SettingRowTitle className={cn(!settings.enabled && 'text-muted-foreground')}>
                    {title}
                    {isModel && modelStates[status] && (
                      <Badge
                        variant={status === 'error' ? 'error' : 'default'}
                        className={cn(
                          'text-[11px]',
                          status === 'ready' && 'bg-success-subtle text-success-subtle-foreground'
                        )}>
                        {modelStates[status]}
                      </Badge>
                    )}
                  </SettingRowTitle>
                  <p className="text-xs leading-5 text-muted-foreground">{description}</p>
                </div>
              </div>
              <div className="ml-auto flex flex-wrap items-center justify-end gap-3">
                {isModel && status === 'downloading' && (
                  <Button variant="outline" size="sm" className="h-8" onClick={() => void localModel.cancel()}>
                    <X />
                    {t('settings.dependencies.localModels.cancel')}
                  </Button>
                )}
                {isModel && (status === 'not_downloaded' || status === 'error') && (
                  <Button variant="outline" size="sm" className="h-8" onClick={() => void download()}>
                    {status === 'error' ? <RefreshCw /> : <Download />}
                    {status === 'error' ? t('common.retry') : t('common.download')}
                  </Button>
                )}
                {isModel && status === 'ready' && (
                  <RemoveButton
                    label={t('settings.redaction.layers.local_model.remove_model')}
                    loading={removing}
                    onClick={() => setConfirmRemove(true)}
                  />
                )}
                <Switch
                  aria-label={title}
                  checked={settings.layers[key]}
                  disabled={!settings.enabled || (isModel && (status !== 'ready' || removing))}
                  onCheckedChange={(checked) => void controller.setLayerEnabled(key, checked)}
                />
              </div>
            </SettingRow>
          </div>
        )
      })}
      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        destructive
        title={t('settings.redaction.layers.local_model.remove_model')}
        description={t('settings.dependencies.localModels.uninstallConfirm', {
          name: t('settings.redaction.layers.local_model.title')
        })}
        cancelText={t('common.cancel')}
        confirmText={t('settings.dependencies.localModels.uninstall')}
        confirmDisabled={status !== 'ready'}
        onConfirm={remove}
      />
      {status === 'downloading' && <LocalModelDownloadProgress percent={localModel.percent} className="mt-2 pb-2" />}
    </Group>
  )
}

type ExemptionOption = ComboboxOption<{ searchText?: string }>

function matchesExemptionOption(option: ExemptionOption, search: string): boolean {
  const haystack = option.searchText ?? [option.label, option.value, option.description].filter(Boolean).join(' ')
  return matchesProviderQuery(haystack, search)
}

function ExemptionPicker({
  title,
  description,
  searchPlaceholder,
  selected,
  options,
  filterOption,
  onChange
}: {
  title: string
  description: string
  searchPlaceholder: string
  selected: string[]
  options: ExemptionOption[]
  filterOption?: (option: ExemptionOption, search: string) => boolean
  onChange: (id: string, exempt: boolean) => Promise<void>
}) {
  const { t } = useTranslation()
  if (!options.length && !selected.length) return null

  // Saved exemptions must remain removable even when the provider or model leaves the catalog.
  const available = new Set(options.map(({ value }) => value))
  const missing = selected.filter((id) => !available.has(id)).map((id) => ({ value: id, label: id }))
  const first = options.find(({ value }) => value === selected[0])

  const changeSelection = (ids: string | string[]) => {
    if (!Array.isArray(ids)) return
    const previous = new Set(selected)
    const next = new Set(ids)
    for (const id of new Set([...previous, ...next])) {
      const exempt = next.has(id)
      if (previous.has(id) !== exempt) void onChange(id, exempt)
    }
  }

  return (
    <>
      <SettingDivider className={settingsFlatDividerClassName} />
      <SettingRow>
        <div className="min-w-0 flex-1 basis-56 space-y-0.5">
          <SettingRowTitle>{title}</SettingRowTitle>
          <p className="text-xs leading-5 text-muted-foreground">{description}</p>
        </div>
        <div className={cn(settingsControlClasses.field, 'ml-auto')}>
          <Combobox
            multiple
            width="100%"
            size="sm"
            className="h-8 bg-transparent"
            popoverAlign="end"
            popoverClassName="[&_[data-slot=command-list]]:max-h-[min(18rem,32dvh)]"
            aria-label={title}
            value={selected}
            options={[...missing, ...options]}
            filterOption={filterOption}
            onChange={changeSelection}
            placeholder={t('common.select')}
            emptyText={t('common.no_results')}
            searchPlaceholder={searchPlaceholder}
            renderValue={() =>
              selected.length ? (
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  {first?.icon}
                  <span className="truncate" title={selected[0]}>
                    {first?.label ?? selected[0]}
                  </span>
                  {selected.length > 1 && <Badge className="ml-auto tabular-nums">+{selected.length - 1}</Badge>}
                </span>
              ) : (
                <span className="text-muted-foreground">{t('common.select')}</span>
              )
            }
          />
        </div>
      </SettingRow>
    </>
  )
}

function Exemptions({ controller }: { controller: RedactionController }) {
  const { t } = useTranslation()
  const { providers } = useProviders()
  const { models } = useModels()
  const { settings } = controller
  const providerNames = new Map(providers.map(({ id, name }) => [id, name]))

  return (
    <Group id="setting-redaction-exemptions" title={t('settings.redaction.exemptions.title')}>
      <SettingRow>
        <div className="min-w-0 flex-1 space-y-0.5">
          <SettingRowTitle>{t('settings.redaction.exemptions.local_models.title')}</SettingRowTitle>
          <p className="text-xs leading-5 text-muted-foreground">
            {t('settings.redaction.exemptions.local_models.desc')}
          </p>
        </div>
        <Switch
          aria-label={t('settings.redaction.exemptions.local_models.title')}
          checked={settings.exemptLocalModels}
          onCheckedChange={(checked) => void controller.setExemptLocalModels(checked)}
        />
      </SettingRow>
      <ExemptionPicker
        title={t('settings.redaction.exemptions.providers.title')}
        description={t('settings.redaction.exemptions.providers.desc')}
        searchPlaceholder={t('settings.provider.search')}
        selected={settings.exemptProviderIds}
        options={providers.map((provider) => ({
          value: provider.id,
          label: getProviderDisplayName(provider),
          description: provider.id,
          searchText: [getProviderSearchString(provider), getProviderDisplayName(provider), provider.name].join(' '),
          icon: <ProviderIcon id={provider.id} />
        }))}
        filterOption={matchesExemptionOption}
        onChange={controller.setProviderExemption}
      />
      <ExemptionPicker
        title={t('settings.redaction.exemptions.models.title')}
        description={t('settings.redaction.exemptions.models.desc')}
        searchPlaceholder={t('settings.models.manage.search_models_placeholder')}
        selected={settings.exemptModelIds}
        options={models.map(({ id, name, providerId }) => ({
          value: id,
          label: `${name} · ${providerNames.get(providerId) ?? providerId}`,
          description: id,
          icon: <ProviderIcon id={providerId} />
        }))}
        onChange={controller.setModelExemption}
      />
    </Group>
  )
}

export function RulesConfigTab({ controller }: { controller: RedactionController }) {
  const { t } = useTranslation()
  const { settings } = controller
  const [confirmClear, setConfirmClear] = useState(false)
  const clearLogs = async () => {
    try {
      await controller.clearLogs()
      toast.success(t('settings.redaction.reliability.cleared'))
      return true
    } catch {
      toast.error(t('common.save_failed'))
      return false
    }
  }

  return (
    <>
      <DetectionLayers controller={controller} />
      <Group id="setting-redaction-custom-rules" title={t('settings.redaction.custom_rules.title')}>
        <SettingRow>
          <p className="min-w-0 flex-1 basis-48 text-xs leading-5 text-muted-foreground">
            {t('settings.redaction.custom_rules.desc')}
          </p>
          <RedactionEntryDialog kind="rule" controller={controller} />
        </SettingRow>
        {settings.customRules.map((rule) => (
          <div key={rule.id}>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow>
              <div className="min-w-0 flex-1 space-y-0.5">
                <SettingRowTitle className="wrap-anywhere">
                  {rule.name}
                  <Badge variant="outline">
                    {rule.isRegex
                      ? t('settings.redaction.custom_rules.regex')
                      : t('settings.redaction.custom_rules.literal')}
                  </Badge>
                </SettingRowTitle>
                <p className="font-mono text-xs wrap-anywhere text-muted-foreground">{rule.pattern}</p>
              </div>
              <div className="flex items-center gap-3">
                <RemoveButton label={t('common.delete')} onClick={() => void controller.removeCustomRule(rule.id)} />
                <Switch
                  aria-label={rule.name}
                  checked={rule.enabled}
                  onCheckedChange={(checked) => void controller.toggleCustomRule(rule.id, checked)}
                />
              </div>
            </SettingRow>
          </div>
        ))}
      </Group>
      <Group id="setting-redaction-whitelist" title={t('settings.redaction.whitelist.title')}>
        <SettingRow>
          <p className="min-w-0 flex-1 basis-48 text-xs leading-5 text-muted-foreground">
            {t('settings.redaction.whitelist.desc')}
          </p>
          <RedactionEntryDialog kind="whitelist" controller={controller} />
        </SettingRow>
        {settings.whitelist.map((item) => (
          <div key={item.id}>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow>
              <div className="min-w-0 flex-1 space-y-0.5">
                <SettingRowTitle className="font-mono text-xs wrap-anywhere">{item.value}</SettingRowTitle>
                {item.note && <p className="text-xs wrap-anywhere text-muted-foreground">{item.note}</p>}
              </div>
              <RemoveButton label={t('common.delete')} onClick={() => void controller.removeWhitelistItem(item.id)} />
            </SettingRow>
          </div>
        ))}
      </Group>
      <Exemptions controller={controller} />
      <Group id="setting-redaction-reliability" title={t('settings.redaction.reliability.title')}>
        <SettingRow>
          <SettingRowTitle id="redaction-failure-mode-label">
            {t('settings.redaction.reliability.failure_mode.title')}
            <HelpTooltip content={t('settings.redaction.reliability.failure_mode.help')} />
          </SettingRowTitle>
          <SegmentedControl<RedactionFailureMode>
            aria-labelledby="redaction-failure-mode-label"
            size="sm"
            className="ml-auto"
            value={settings.failureMode}
            options={[
              { value: 'fail-open', label: t('settings.redaction.reliability.failure_mode.fail_open') },
              { value: 'fail-closed', label: t('settings.redaction.reliability.failure_mode.fail_closed') }
            ]}
            onValueChange={(value) => void controller.setFailureMode(value)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <SettingRowTitle id="redaction-retention-label">
            {t('settings.redaction.reliability.retention.title')}
          </SettingRowTitle>
          <SegmentedControl
            aria-labelledby="redaction-retention-label"
            size="sm"
            className="ml-auto"
            value={String(settings.retentionDays)}
            options={[
              { value: '7', label: t('settings.redaction.reliability.retention.days_7') },
              { value: '30', label: t('settings.redaction.reliability.retention.days_30') }
            ]}
            onValueChange={(value) => void controller.setRetentionDays(value === '7' ? 7 : 30)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <div className="min-w-0 flex-1 basis-48 space-y-0.5">
            <SettingRowTitle>{t('settings.redaction.reliability.clear_logs.title')}</SettingRowTitle>
            <p className="text-xs leading-5 text-muted-foreground">
              {t('settings.redaction.reliability.clear_logs.desc')}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="ml-auto h-8 text-destructive hover:text-destructive"
            onClick={() => setConfirmClear(true)}>
            <Trash2 />
            {t('settings.redaction.reliability.clear_logs.action')}
          </Button>
          <ConfirmDialog
            open={confirmClear}
            onOpenChange={setConfirmClear}
            destructive
            title={t('settings.redaction.reliability.clear_logs.title')}
            description={t('settings.redaction.reliability.clear_logs.desc')}
            cancelText={t('common.cancel')}
            confirmText={t('settings.redaction.reliability.clear_logs.action')}
            onConfirm={clearLogs}
          />
        </SettingRow>
      </Group>
    </>
  )
}
