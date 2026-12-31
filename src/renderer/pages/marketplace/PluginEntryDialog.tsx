import { ExternalLink, Loader2 } from 'lucide-react'
import { type FormEvent, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, DialogFooter, Input, Label, RadioGroup, RadioGroupItem } from '@cherrystudio/ui'
import { ExtensionIcon } from '@renderer/components/extensions/ExtensionIcon'
import { getBuiltInMcpServerDescriptionLabelKey } from '@renderer/i18n/label'
import { openExternalWebsite } from '@renderer/services/website'
import { PRESET_MCP_SERVERS } from '@shared/data/presets/mcpServers'
import type { PluginMarketplaceParam } from '@shared/types/pluginMarketplace'
import { localizePluginText, pluginParamId } from '@shared/utils/pluginMarketplace'

import { MarketplaceDetailBody, MarketplaceDetailContent, MarketplaceDetailHeader } from './MarketplaceComponents'
import type { PluginMarketEntry } from './pluginCatalog'
import type { PluginInstallChoice } from './usePluginInstaller'

function isSecret(param: PluginMarketplaceParam): boolean {
  return param.in === 'query' || param.in === 'header' || /key|token|secret/i.test(param.key)
}

/** Details of one entry, with whatever has to be filled in before it can be installed. */
export function PluginEntryDialog({
  entry,
  subtitle,
  installing,
  choosing,
  onInstall,
  onUse,
  onClose
}: {
  entry: PluginMarketEntry
  subtitle: string
  installing: boolean
  /** Offers the editions again although one is already installed. */
  choosing: boolean
  onInstall: (choice: PluginInstallChoice) => void
  onUse: () => void
  onClose: () => void
}) {
  const { t, i18n } = useTranslation()
  const formId = useId()
  const install = entry.item.install.kind === 'official' ? null : entry.item.install
  const preset = install?.kind === 'builtin' ? install : null
  // Fixed while the dialog is open: a finished install must not swap the form out before it closes.
  const [canInstall] = useState(() => Boolean(install) && (!entry.server || choosing))
  const variants = preset?.variants ?? []
  const [variant, setVariant] = useState(
    () => variants.find(({ name }) => name === entry.server?.name)?.name ?? preset?.name
  )
  const [values, setValues] = useState<Record<string, string>>({})
  const params = canInstall && install ? install.params : []
  const incomplete = params.some((param) => param.required !== false && !values[pluginParamId(param)]?.trim())
  const unchanged = choosing && variant === entry.server?.name
  const website =
    entry.item.docUrl ?? PRESET_MCP_SERVERS.find(({ name }) => name === (variant ?? preset?.name))?.reference
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (canInstall && !incomplete && !unchanged && !installing) onInstall({ name: variant, values })
  }

  return (
    <MarketplaceDetailContent
      size="sm"
      closeOnOverlayClick={!installing}
      onEscapeKeyDown={(event) => installing && event.preventDefault()}>
      <MarketplaceDetailHeader
        name={entry.name}
        description={entry.summary}
        icon={<ExtensionIcon id={entry.id} logoUrl={entry.item.icon} size="lg" />}>
        {subtitle ? <p className="mt-0.5 text-xs text-muted-foreground">{subtitle}</p> : null}
      </MarketplaceDetailHeader>
      <MarketplaceDetailBody>
        <p className="text-sm leading-6 wrap-break-word text-muted-foreground">
          {variant ? t(getBuiltInMcpServerDescriptionLabelKey(variant)) : entry.description}
        </p>
        {canInstall && install ? (
          <form id={formId} className="space-y-4" onSubmit={submit}>
            {variants.length > 1 ? (
              <RadioGroup
                value={variant}
                onValueChange={(next) => setVariant(variants.find(({ name }) => name === next)?.name)}
                aria-label={t('marketplace.plugin.variant.label')}
                className="flex gap-5">
                {variants.map((option) => (
                  <Label key={option.name} className="flex cursor-pointer items-center gap-2 text-sm font-normal">
                    <RadioGroupItem value={option.name} />
                    {option.labelKey ? t(option.labelKey) : localizePluginText(option.label, i18n.language)}
                  </Label>
                ))}
              </RadioGroup>
            ) : null}
            {params.map((param) => {
              const id = `${formId}-${pluginParamId(param)}`
              const label = param.labelKey ? t(param.labelKey) : param.label
              return (
                <div key={id} className="space-y-1.5">
                  <Label htmlFor={id} className="text-sm">
                    {label}
                    {param.required === false ? (
                      <span className="font-normal text-muted-foreground">
                        {t('marketplace.plugin.param.optional')}
                      </span>
                    ) : null}
                  </Label>
                  <Input
                    id={id}
                    type={isSecret(param) ? 'password' : 'text'}
                    autoComplete="off"
                    spellCheck={false}
                    required={param.required !== false}
                    value={values[pluginParamId(param)] ?? ''}
                    onChange={(event) => setValues((prev) => ({ ...prev, [pluginParamId(param)]: event.target.value }))}
                  />
                </div>
              )
            })}
            {params.some(isSecret) ? (
              <p className="text-xs text-muted-foreground">{t('marketplace.plugin.param.local_only')}</p>
            ) : null}
          </form>
        ) : null}
        {install?.kind === 'remote' ? (
          <p className="text-xs wrap-break-word text-muted-foreground">
            {t('marketplace.plugin.connects_to', { host: new URL(install.url).host })}
          </p>
        ) : null}
      </MarketplaceDetailBody>
      <DialogFooter className="shrink-0 items-center px-5 pt-1 pb-4">
        {website ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="mr-auto -ml-2 text-muted-foreground"
            onClick={() => void openExternalWebsite(website)}>
            {t('marketplace.open_website')}
            <ExternalLink className="size-3.5" />
          </Button>
        ) : null}
        <Button type="button" variant="ghost" size="sm" disabled={installing} onClick={onClose}>
          {t('common.close')}
        </Button>
        {canInstall ? (
          <Button type="submit" form={formId} size="sm" disabled={incomplete || unchanged || installing}>
            {installing ? <Loader2 className="size-4 animate-spin" /> : null}
            {t(install?.auth === 'oauth' ? 'marketplace.plugin.sign_in_and_install' : 'settings.mcp.install')}
          </Button>
        ) : entry.server?.isActive ? (
          <Button type="button" size="sm" onClick={onUse}>
            {t('marketplace.plugin.use_in_chat')}
          </Button>
        ) : null}
      </DialogFooter>
    </MarketplaceDetailContent>
  )
}
