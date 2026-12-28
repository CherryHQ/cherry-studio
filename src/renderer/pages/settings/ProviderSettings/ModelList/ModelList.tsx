import React, { memo } from 'react'

import { ButtonGroup } from '@cherrystudio/ui'
import { useProviderById } from '@renderer/hooks/useProvider'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'

import { modelListClasses } from '../primitives/ProviderSettingsPrimitives'
import { canRunApiModelCheck } from '../utils/healthCheck'
import { useModelListHealthRun } from './modelListHealthContext'
import ProviderModelAdd from './ProviderModelAdd'
import ProviderModelCheck from './ProviderModelCheck'
import ProviderModelDownload from './ProviderModelDownload'
import ProviderModelList from './ProviderModelList'
import ProviderModelPullReconcile from './ProviderModelPullReconcile'

interface ModelListProps {
  scrollElement?: HTMLDivElement | null
  providerId: string
  modelPullGuideVersion?: number
  onContinueApiSetup?: () => void
}

function ModelListContent({
  scrollElement,
  providerId,
  modelPullGuideVersion = 0,
  onContinueApiSetup
}: {
  scrollElement?: HTMLDivElement | null
  providerId: string
  modelPullGuideVersion?: number
  onContinueApiSetup?: () => void
}) {
  const { isModelChecking, canSelectApiKey, completedModelStatuses } = useModelListHealthRun()
  const { provider } = useProviderById(providerId)
  const showToolbarModelCheck = !canSelectApiKey && canRunApiModelCheck(provider)
  const disabled = isModelChecking

  return (
    <>
      <ProviderModelList
        scrollElement={scrollElement}
        providerId={providerId}
        disabled={disabled}
        completedModelStatuses={completedModelStatuses}
        onContinueApiSetup={onContinueApiSetup}
        actions={({ disabled: toolbarDisabled }) => (
          <>
            {showToolbarModelCheck ? <ProviderModelCheck /> : null}
            <ButtonGroup className={modelListClasses.toolbarButtonGroup}>
              <ProviderModelPullReconcile
                providerId={providerId}
                disabled={toolbarDisabled}
                guideVersion={modelPullGuideVersion}
              />
              {providerId === 'ovms' ? (
                <ProviderModelDownload providerId={providerId} disabled={toolbarDisabled} />
              ) : (
                <ProviderModelAdd providerId={providerId} disabled={toolbarDisabled} />
              )}
            </ButtonGroup>
          </>
        )}
      />
    </>
  )
}

const ModelList: React.FC<ModelListProps> = ({
  scrollElement,
  providerId,
  modelPullGuideVersion = 0,
  onContinueApiSetup
}) => {
  return (
    <div className={modelListClasses.cqRoot}>
      <section data-testid="provider-model-list" className={modelListClasses.section}>
        {providerId === LOCAL_LLM_PROVIDER_ID ? (
          <ProviderModelList providerId={providerId} scrollElement={scrollElement} disabled={false} />
        ) : (
          <ModelListContent
            scrollElement={scrollElement}
            providerId={providerId}
            modelPullGuideVersion={modelPullGuideVersion}
            onContinueApiSetup={onContinueApiSetup}
          />
        )}
      </section>
    </div>
  )
}

export default memo(ModelList)
