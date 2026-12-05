import React from 'react'
import { useTranslation } from 'react-i18next'

import MessageTimelineMarker from './MessageTimelineMarker'

/**
 * Divider marking where the runtime lost the prior CLI conversation (stale resume target) and
 * continued on a fresh one — the reply below it has no memory of earlier turns.
 */
const ConversationResetBlock: React.FC = () => {
  const { t } = useTranslation()

  return (
    <MessageTimelineMarker>
      <span className="shrink-0">{t('message.conversation_reset')}</span>
    </MessageTimelineMarker>
  )
}

export default React.memo(ConversationResetBlock)
