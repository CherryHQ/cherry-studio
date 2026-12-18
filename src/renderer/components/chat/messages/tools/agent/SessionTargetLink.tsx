import { useTranslation } from 'react-i18next'

import { CONVERSATION_ROUTES } from '@shared/utils/conversationRoute'

import { useOptionalMessageListActions } from '../../MessageListProvider'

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
      <span className="block truncate font-normal text-foreground" title={label}>
        {label}
      </span>
    )
  }

  const route = CONVERSATION_ROUTES[conversationType]
  return (
    <button
      type="button"
      role="link"
      title={label}
      aria-label={`${t('message.tools.sessionCreate.open')}: ${label}`}
      className="relative z-10 -mx-1 block max-w-full cursor-pointer truncate rounded-sm px-1 py-0.5 text-sm font-normal text-link no-underline hover:bg-foreground/3 hover:no-underline focus-visible:bg-foreground/5 active:bg-foreground/6"
      onClick={(event) => {
        event.stopPropagation()
        void navigate({ path: route.path, query: { [route.keyParam]: sessionId } })
      }}>
      {label}
    </button>
  )
}
