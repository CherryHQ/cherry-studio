import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { CherryCloudModelSelector as ModelSelector } from '@renderer/components/cherryCloud/CherryCloudModelSelector'
import type { ModelSelectorFilter } from '@renderer/components/ModelSelector'
import type { Model } from '@shared/data/types/model'

export interface AgentCompactionRecoveryActionsProps {
  canEditAndRetry: boolean
  disabled?: boolean
  onEditAndResend?: () => void | Promise<void>
  onRetry?: () => void | Promise<boolean | void>
  activeModel?: Model
  onModelSelect?: (model: Model | undefined) => void | Promise<void>
  modelFilter?: ModelSelectorFilter
}

export function AgentCompactionRecoveryActions({
  canEditAndRetry,
  disabled = false,
  onEditAndResend,
  onRetry,
  activeModel,
  onModelSelect,
  modelFilter
}: AgentCompactionRecoveryActionsProps) {
  const { t } = useTranslation()
  const [retrying, setRetrying] = useState(false)
  const controlsDisabled = disabled || retrying

  const handleRetry = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    if (!onRetry || controlsDisabled) return
    setRetrying(true)
    void Promise.resolve(onRetry()).finally(() => setRetrying(false))
  }

  const handleEdit = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    if (!onEditAndResend || controlsDisabled) return
    void onEditAndResend()
  }

  return (
    <div className="contents" onClick={(event) => event.stopPropagation()}>
      {canEditAndRetry && onRetry && (
        <Button size="sm" type="button" variant="outline" disabled={controlsDisabled} onClick={handleRetry}>
          {t('agent.compaction_recovery.retry')}
        </Button>
      )}
      {canEditAndRetry && onEditAndResend && (
        <Button size="sm" type="button" variant="outline" disabled={controlsDisabled} onClick={handleEdit}>
          {t('agent.compaction_recovery.edit_trim')}
        </Button>
      )}
      {onModelSelect && (
        <ModelSelector
          allowPresentationSwitch
          multiple={false}
          includeAgentOnlyModels
          value={activeModel}
          onSelect={(model) => {
            if (controlsDisabled) return
            void onModelSelect(model)
          }}
          filter={modelFilter}
          trigger={
            <Button
              size="sm"
              type="button"
              variant="outline"
              disabled={controlsDisabled}
              onClick={(event) => event.stopPropagation()}>
              {t('agent.compaction_recovery.switch_model')}
            </Button>
          }
        />
      )}
      {!canEditAndRetry && (
        <span className="text-xs text-muted-foreground">{t('agent.compaction_recovery.clear_hint')}</span>
      )}
    </div>
  )
}
