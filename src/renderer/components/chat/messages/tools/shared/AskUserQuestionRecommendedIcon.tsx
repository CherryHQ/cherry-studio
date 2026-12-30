import { ThumbsUp } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { NormalTooltip } from '@cherrystudio/ui'

export function AskUserQuestionRecommendedIcon() {
  const { t } = useTranslation()
  const label = t('agent.askUserQuestion.recommended')

  return (
    <NormalTooltip content={label}>
      <span role="img" aria-label={label} className="ml-1.5 inline-flex shrink-0 items-center align-text-bottom">
        <ThumbsUp
          className="lucide-custom size-3.5 text-primary"
          fill="currentColor"
          fillOpacity={0.2}
          aria-hidden="true"
        />
      </span>
    </NormalTooltip>
  )
}
