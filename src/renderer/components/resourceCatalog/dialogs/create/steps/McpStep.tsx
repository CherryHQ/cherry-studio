import { type UseFormReturn, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { McpCapabilityList } from '@renderer/components/resourceCatalog/dialogs/components/McpCapabilityList'
import type { McpServer } from '@shared/data/types/mcpServer'

import type { ResourceCreateWizardFormValues } from '../types'

type McpStepProps = {
  form: UseFormReturn<ResourceCreateWizardFormValues>
  onFeaturedInstall: (install: Promise<McpServer>) => Promise<void>
  isSubmitting?: boolean
  portalContainer: HTMLElement | null
}

/** Agent MCP servers, bound to `mcpServerIds`. */
export function McpStep({ form, onFeaturedInstall, isSubmitting = false, portalContainer }: McpStepProps) {
  const { t } = useTranslation()
  const [mcpServerIds, agentType] = useWatch({ control: form.control, name: ['mcpServerIds', 'agentType'] })

  return (
    <div className="flex flex-col gap-3">
      {agentType === 'local' ? (
        <div className="rounded-lg border border-border-subtle bg-muted/40 px-3 py-2 text-muted-foreground text-xs leading-relaxed">
          {t('library.config.dialogs.create.local.mcp_inherit_hint')}
        </div>
      ) : null}
      <McpCapabilityList
        kind="agent"
        selectedIds={mcpServerIds}
        onFeaturedInstall={onFeaturedInstall}
        onSelectedIdsChange={(ids) => form.setValue('mcpServerIds', ids, { shouldDirty: true })}
        emptyLabel={t('library.config.agent.section.tools.no_mcp_bound')}
        portalContainer={portalContainer}
        disabled={isSubmitting}
      />
    </div>
  )
}
