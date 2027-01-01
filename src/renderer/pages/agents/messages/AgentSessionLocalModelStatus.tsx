import { memo, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { PlaceholderShimmerText } from '@renderer/components/chat/messages/blocks/PlaceholderShimmerText'
import { useSharedCacheValue } from '@renderer/data/hooks/useCache'
import { localLlmProgressKey } from '@shared/data/presets/localLlm'

const AgentSessionLocalModelStatus = ({ sessionId, fallback }: { sessionId: string; fallback: ReactNode }) => {
  const { t } = useTranslation()
  const progress = useSharedCacheValue(localLlmProgressKey(sessionId))
  if (!progress) return <>{fallback}</>

  return (
    <div role="status" className="flex min-h-7 items-center text-[13px] text-muted-foreground">
      <PlaceholderShimmerText>
        {progress.percent === undefined
          ? t('agent.session.local_model.preparing')
          : t('agent.session.local_model.processing', { percent: progress.percent })}
      </PlaceholderShimmerText>
    </div>
  )
}

export default memo(AgentSessionLocalModelStatus)
