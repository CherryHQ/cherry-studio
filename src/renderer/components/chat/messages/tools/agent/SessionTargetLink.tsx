import { useTranslation } from 'react-i18next'

import { Tooltip } from '@cherrystudio/ui'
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
  const navigate = useOptionalMessageListActions()?.navigateToRoute
  if (!sessionId?.trim() || !navigate) {
    return (
      <Tooltip content={label} asChild>
        <span tabIndex={0} className="block truncate font-normal text-foreground">
          {label}
        </span>
      </Tooltip>
    )
  }

  const route = CONVERSATION_ROUTES[conversationType]
  return (
    <Tooltip content={label} asChild>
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
    </Tooltip>
  )
}
