import { Download, Plus, RefreshCw, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Badge,
  Button,
  ConfirmDialog,
  HelpTooltip,
  Input,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch
} from '@cherrystudio/ui'
import { LocalModelDownloadProgress } from '@renderer/components/LocalModelDownloadProgress'
import { SettingDivider, SettingGroup, SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import { useLocalModel } from '@renderer/hooks/useLocalModel'
import { useProviders } from '@renderer/hooks/useProvider'
import type { useRedactionSettings } from '@renderer/hooks/useRedactionSettings'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import { LOCAL_REDACTION_BUNDLE_ID } from '@shared/data/presets/localModel'
import {
  type RedactionCategory,
  type RedactionFailureMode,
  type RedactionRetentionDays,
  validateCustomRulePattern
} from '@shared/data/types/redaction'

import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '../../settingsStyles'

type RedactionController = ReturnType<typeof useRedactionSettings>

const CUSTOM_RULE_CATEGORIES: readonly RedactionCategory[] = ['custom', 'password', 'api_key', 'account', 'person']

const CATEGORY_LABEL_KEYS: Partial<Record<RedactionCategory, string>> = {
  custom: 'settings.redaction.categories.custom',
  password: 'settings.redaction.categories.password',
  api_key: 'settings.redaction.categories.api_key',
  account: 'settings.redaction.categories.account',
  person: 'settings.redaction.categories.person'
}

const PATTERN_ERROR_KEYS: Record<string, string> = {
  empty: 'settings.redaction.custom_rules.error.empty',
  too_long: 'settings.redaction.custom_rules.error.too_long',
  invalid_regex: 'settings.redaction.custom_rules.error.invalid_regex'
}

export function RulesConfigTab({ controller }: { controller: RedactionController }) {
  const { t } = useTranslation()
  const { settings } = controller
  const { providers } = useProviders()
  const localModel = useLocalModel(LOCAL_REDACTION_BUNDLE_ID)

  const [ruleName, setRuleName] = useState('')
  const [rulePattern, setRulePattern] = useState('')
  const [ruleIsRegex, setRuleIsRegex] = useState(false)
  const [ruleCategory, setRuleCategory] = useState<RedactionCategory>('custom')
  const [whitelistValue, setWhitelistValue] = useState('')
  const [whitelistNote, setWhitelistNote] = useState('')
  const [isClearing, setIsClearing] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [isRemovingModel, setIsRemovingModel] = useState(false)

  const handleDownloadModel = async () => {
    try {
      await localModel.download()
    } catch {
      toast.error(t('settings.redaction.layers.local_model.download_failed'))
    }
  }

  const handleRemoveModel = async () => {
    setIsRemovingModel(true)
    try {
      const result = await localModel.remove()
      if (result.removed) {
        toast.success(t('settings.redaction.layers.local_model.model_removed'))
      }
    } catch {
      toast.error(t('common.save_failed'))
    } finally {
      setIsRemovingModel(false)
    }
  }

  const modelBadgeVariant =
    localModel.status === 'ready' ? 'info' : localModel.status === 'error' ? 'error' : 'secondary'
  const modelBadgeText =
    localModel.status === 'ready'
      ? t('settings.redaction.layers.local_model.ready')
      : localModel.status === 'downloading'
        ? `${Math.round(localModel.percent)}%`
        : localModel.status === 'unsupported'
          ? t('settings.redaction.layers.local_model.unsupported')
          : localModel.status === 'error'
            ? t('settings.redaction.layers.local_model.download_failed')
            : t('settings.redaction.layers.local_model.not_downloaded')

  const patternError = rulePattern.length > 0 ? validateCustomRulePattern(rulePattern, ruleIsRegex) : null
  const canAddRule = ruleName.trim().length > 0 && rulePattern.trim().length > 0 && patternError === null

  const handleAddRule = async () => {
    if (!canAddRule) return
    const saved = await controller.addCustomRule({
      name: ruleName.trim(),
      pattern: rulePattern,
      isRegex: ruleIsRegex,
      category: ruleCategory,
      enabled: true
    })
    if (!saved) return
    setRuleName('')
    setRulePattern('')
    toast.success(t('settings.redaction.custom_rules.added'))
  }

  const handleAddWhitelist = async () => {
    if (!whitelistValue.trim()) return
    if (!(await controller.addWhitelistItem(whitelistValue, whitelistNote))) return
    setWhitelistValue('')
    setWhitelistNote('')
    toast.success(t('settings.redaction.whitelist.added'))
  }

  const handleClearLogs = async () => {
    setIsClearing(true)
    try {
      await controller.clearLogs()
      toast.success(t('settings.redaction.reliability.cleared'))
    } catch {
      toast.error(t('common.save_failed'))
    } finally {
      setIsClearing(false)
    }
  }

  const disabledGroupClass = cn(!settings.enabled && 'opacity-60')

  return (
    <div className="flex flex-col gap-6">
      {/* Detection layers */}
      <SettingGroup
        id="setting-redaction-layers"
        variant="plain"
        className={cn(settingsFlatGroupClassName, 'mt-0', disabledGroupClass)}>
        <div className="mb-2 flex items-center gap-2">
          <h3 className="text-sm font-medium">{t('settings.redaction.layers.title')}</h3>
        </div>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <div className="flex flex-col gap-0.5 pr-4">
            <SettingRowTitle>{t('settings.redaction.layers.secrets.title')}</SettingRowTitle>
            <span className="text-xs text-muted-foreground">{t('settings.redaction.layers.secrets.desc')}</span>
          </div>
          <Switch
            aria-label={t('settings.redaction.layers.secrets.title')}
            checked={settings.layers.secrets}
            disabled={!settings.enabled}
            onCheckedChange={(checked) => void controller.setLayerEnabled('secrets', checked)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <div className="flex flex-col gap-0.5 pr-4">
            <SettingRowTitle>{t('settings.redaction.layers.rules.title')}</SettingRowTitle>
            <span className="text-xs text-muted-foreground">{t('settings.redaction.layers.rules.desc')}</span>
          </div>
          <Switch
            aria-label={t('settings.redaction.layers.rules.title')}
            checked={settings.layers.rules}
            disabled={!settings.enabled}
            onCheckedChange={(checked) => void controller.setLayerEnabled('rules', checked)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <div className="flex flex-col gap-0.5 pr-4">
            <div className="flex flex-wrap items-center gap-2">
              <SettingRowTitle>{t('settings.redaction.layers.local_model.title')}</SettingRowTitle>
              <Badge variant={modelBadgeVariant}>{modelBadgeText}</Badge>
            </div>
            <span className="text-xs text-muted-foreground">
              {localModel.status === 'unsupported'
                ? t('settings.redaction.layers.local_model.unsupported_hint')
                : localModel.status !== 'ready'
                  ? t('settings.redaction.layers.local_model.requires_model_hint')
                  : t('settings.redaction.layers.local_model.desc')}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {localModel.status === 'downloading' ? (
              <Button variant="outline" size="sm" className="h-8" onClick={() => void localModel.cancel()}>
                <X className="mr-1 size-3.5" />
                {t('settings.dependencies.localModels.cancel')}
              </Button>
            ) : localModel.status === 'not_downloaded' || localModel.status === 'error' ? (
              <Button variant="outline" size="sm" className="h-8" onClick={() => void handleDownloadModel()}>
                {localModel.status === 'error' ? (
                  <RefreshCw className="mr-1 size-3.5" />
                ) : (
                  <Download className="mr-1 size-3.5" />
                )}
                {t(
                  localModel.status === 'error'
                    ? 'common.retry'
                    : 'settings.redaction.layers.local_model.download_model'
                )}
              </Button>
            ) : localModel.status === 'ready' ? (
              <Button
                variant="ghost"
                size="icon"
                className="size-8"
                disabled={isRemovingModel}
                aria-label={t('settings.redaction.layers.local_model.remove_model')}
                onClick={() => setConfirmRemove(true)}>
                <Trash2 className="size-4" />
              </Button>
            ) : null}
            <Switch
              aria-label={t('settings.redaction.layers.local_model.title')}
              checked={settings.layers.localModel}
              disabled={!settings.enabled || localModel.status !== 'ready'}
              onCheckedChange={(checked) => void controller.setLayerEnabled('localModel', checked)}
            />
          </div>
        </SettingRow>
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
          confirmDisabled={localModel.status !== 'ready'}
          onConfirm={handleRemoveModel}
        />
        {localModel.status === 'downloading' ? (
          <LocalModelDownloadProgress percent={localModel.percent} className="mt-2 pb-2" />
        ) : null}
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>

      {/* Custom rules */}
      <SettingGroup
        id="setting-redaction-custom-rules"
        variant="plain"
        className={cn(settingsFlatGroupClassName, 'mt-0')}>
        <div className="mb-2 flex items-center gap-2">
          <h3 className="text-sm font-medium">{t('settings.redaction.custom_rules.title')}</h3>
        </div>
        <SettingDivider className={settingsFlatDividerClassName} />
        <div className="flex flex-col gap-2 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              className="h-8 w-36"
              placeholder={t('settings.redaction.custom_rules.name_placeholder')}
              value={ruleName}
              onChange={(event) => setRuleName(event.target.value)}
            />
            <Input
              className="h-8 min-w-48 flex-1"
              placeholder={t('settings.redaction.custom_rules.pattern_placeholder')}
              value={rulePattern}
              onChange={(event) => setRulePattern(event.target.value)}
            />
            <Select value={ruleCategory} onValueChange={(value) => setRuleCategory(value as RedactionCategory)}>
              <SelectTrigger className="h-8 w-32" aria-label={t('settings.redaction.custom_rules.category')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CUSTOM_RULE_CATEGORIES.map((category) => (
                  <SelectItem key={category} value={category}>
                    {t(CATEGORY_LABEL_KEYS[category] ?? 'settings.redaction.categories.custom')}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Switch
                aria-label={t('settings.redaction.custom_rules.regex')}
                checked={ruleIsRegex}
                onCheckedChange={setRuleIsRegex}
              />
              {t('settings.redaction.custom_rules.regex')}
            </label>
            <Button size="sm" className="h-8" disabled={!canAddRule} onClick={() => void handleAddRule()}>
              <Plus className="mr-1 size-3.5" />
              {t('settings.redaction.custom_rules.add')}
            </Button>
          </div>
          {patternError && (
            <p className="text-xs text-destructive" role="alert">
              {t(PATTERN_ERROR_KEYS[patternError] ?? 'settings.redaction.custom_rules.error.invalid_regex')}
            </p>
          )}
        </div>
        {settings.customRules.map((rule) => (
          <div key={rule.id}>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow>
              <div className="flex min-w-0 flex-1 flex-col gap-0.5 pr-4">
                <div className="flex items-center gap-2">
                  <SettingRowTitle>{rule.name}</SettingRowTitle>
                  <Badge variant="outline">
                    {rule.isRegex
                      ? t('settings.redaction.custom_rules.regex')
                      : t('settings.redaction.custom_rules.literal')}
                  </Badge>
                </div>
                <span className="truncate font-mono text-xs text-muted-foreground">{rule.pattern}</span>
              </div>
              <div className="flex items-center gap-2">
                <Switch
                  aria-label={rule.name}
                  checked={rule.enabled}
                  onCheckedChange={(checked) => void controller.toggleCustomRule(rule.id, checked)}
                />
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-8"
                  aria-label={t('common.delete')}
                  onClick={() => void controller.removeCustomRule(rule.id)}>
                  <Trash2 className="size-4" />
                </Button>
              </div>
            </SettingRow>
          </div>
        ))}
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>

      {/* Whitelist */}
      <SettingGroup id="setting-redaction-whitelist" variant="plain" className={cn(settingsFlatGroupClassName, 'mt-0')}>
        <div className="mb-2 flex items-center gap-2">
          <h3 className="text-sm font-medium">{t('settings.redaction.whitelist.title')}</h3>
        </div>
        <SettingDivider className={settingsFlatDividerClassName} />
        <div className="flex flex-wrap items-center gap-2 py-3">
          <Input
            className="h-8 min-w-48 flex-1"
            placeholder={t('settings.redaction.whitelist.value_placeholder')}
            value={whitelistValue}
            onChange={(event) => setWhitelistValue(event.target.value)}
          />
          <Input
            className="h-8 w-44"
            placeholder={t('settings.redaction.whitelist.note_placeholder')}
            value={whitelistNote}
            onChange={(event) => setWhitelistNote(event.target.value)}
          />
          <Button size="sm" className="h-8" disabled={!whitelistValue.trim()} onClick={() => void handleAddWhitelist()}>
            <Plus className="mr-1 size-3.5" />
            {t('settings.redaction.whitelist.add')}
          </Button>
        </div>
        {settings.whitelist.map((item) => (
          <div key={item.id}>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow>
              <div className="flex min-w-0 flex-1 flex-col gap-0.5 pr-4">
                <SettingRowTitle className="font-mono text-xs">{item.value}</SettingRowTitle>
                {item.note && <span className="truncate text-xs text-muted-foreground">{item.note}</span>}
              </div>
              <Button
                variant="ghost"
                size="icon"
                className="size-8"
                aria-label={t('common.delete')}
                onClick={() => void controller.removeWhitelistItem(item.id)}>
                <Trash2 className="size-4" />
              </Button>
            </SettingRow>
          </div>
        ))}
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>

      {/* Exemptions */}
      <SettingGroup
        id="setting-redaction-exemptions"
        variant="plain"
        className={cn(settingsFlatGroupClassName, 'mt-0')}>
        <div className="mb-2 flex items-center gap-2">
          <h3 className="text-sm font-medium">{t('settings.redaction.exemptions.title')}</h3>
        </div>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <div className="flex flex-col gap-0.5 pr-4">
            <SettingRowTitle>{t('settings.redaction.exemptions.local_models.title')}</SettingRowTitle>
            <span className="text-xs text-muted-foreground">
              {t('settings.redaction.exemptions.local_models.desc')}
            </span>
          </div>
          <Switch
            aria-label={t('settings.redaction.exemptions.local_models.title')}
            checked={settings.exemptLocalModels}
            onCheckedChange={(checked) => void controller.setExemptLocalModels(checked)}
          />
        </SettingRow>
        {providers.length > 0 && (
          <>
            <SettingDivider className={settingsFlatDividerClassName} />
            <SettingRow>
              <div className="flex flex-col gap-1 pr-4">
                <SettingRowTitle>{t('settings.redaction.exemptions.providers.title')}</SettingRowTitle>
                <span className="text-xs text-muted-foreground">
                  {t('settings.redaction.exemptions.providers.desc')}
                </span>
              </div>
              <div className="flex flex-wrap justify-end gap-1.5">
                {providers.slice(0, 12).map((provider) => {
                  const isExempt = settings.exemptProviderIds.includes(provider.id)
                  return (
                    <Button
                      key={provider.id}
                      size="sm"
                      variant={isExempt ? 'default' : 'outline'}
                      className="h-7 text-xs"
                      onClick={() => void controller.toggleExemptProvider(provider.id, !isExempt)}>
                      {provider.name}
                    </Button>
                  )
                })}
              </div>
            </SettingRow>
          </>
        )}
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>

      {/* Reliability & Retention */}
      <SettingGroup
        id="setting-redaction-reliability"
        variant="plain"
        className={cn(settingsFlatGroupClassName, 'mt-0')}>
        <div className="mb-2 flex items-center gap-2">
          <h3 className="text-sm font-medium">{t('settings.redaction.reliability.title')}</h3>
        </div>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <div className="flex items-center gap-1.5 pr-4">
            <SettingRowTitle id="redaction-failure-mode-label">
              {t('settings.redaction.reliability.failure_mode.title')}
            </SettingRowTitle>
            <HelpTooltip content={t('settings.redaction.reliability.failure_mode.help')} />
          </div>
          <SegmentedControl<RedactionFailureMode>
            aria-labelledby="redaction-failure-mode-label"
            size="sm"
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
          <SegmentedControl<string>
            aria-labelledby="redaction-retention-label"
            size="sm"
            value={String(settings.retentionDays)}
            options={[
              { value: '7', label: t('settings.redaction.reliability.retention.days_7') },
              { value: '30', label: t('settings.redaction.reliability.retention.days_30') }
            ]}
            onValueChange={(value) => void controller.setRetentionDays(Number(value) as RedactionRetentionDays)}
          />
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        <SettingRow>
          <div className="flex flex-col gap-0.5 pr-4">
            <SettingRowTitle>{t('settings.redaction.reliability.clear_logs.title')}</SettingRowTitle>
            <span className="text-xs text-muted-foreground">{t('settings.redaction.reliability.clear_logs.desc')}</span>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="h-8"
            disabled={isClearing}
            onClick={() => void handleClearLogs()}>
            {t('settings.redaction.reliability.clear_logs.action')}
          </Button>
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
      </SettingGroup>
    </div>
  )
}
