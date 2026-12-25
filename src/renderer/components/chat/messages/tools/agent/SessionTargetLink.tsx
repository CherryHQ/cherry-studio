import { useTranslation } from 'react-i18next'

import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { CONVERSATION_ROUTES } from '@shared/utils/conversationRoute'

import { useOptionalMessageListActions } from '../../MessageListProvider'
import { TOOL_LINK_CLASS } from '../shared/toolActionStyles'

interface SessionTargetLinkProps {
  label: string
  sessionId?: string
  conversationType?: keyof typeof CONVERSATION_ROUTES
}

export function SessionTargetLink({ label, sessionId, conversationType = 'agent' }: SessionTargetLinkProps) {
  const { t } = useTranslation()
  const navigate = useOptionalMessageListActions('tool')?.navigateToRoute
  if (!sessionId?.trim() || !navigate) {
    return (
      <OverflowTitle title={label}>
        <span className="block truncate font-normal text-foreground">{label}</span>
      </OverflowTitle>
    )
  }

  const route = CONVERSATION_ROUTES[conversationType]
  return (
    <OverflowTitle title={label}>
      <button
        type="button"
        role="link"
        aria-label={`${t('message.tools.sessionCreate.open')}: ${label}`}
        className={`relative z-10 block max-w-full truncate ${TOOL_LINK_CLASS}`}
        onClick={(event) => {
          event.stopPropagation()
          void navigate({ path: route.path, query: { [route.keyParam]: sessionId } })
        }}>
        {label}
      </button>
    </OverflowTitle>
  )
}
