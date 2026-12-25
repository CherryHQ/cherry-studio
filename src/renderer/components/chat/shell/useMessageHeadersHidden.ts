import { usePreference } from '@data/hooks/usePreference'

/** Whether messages leave out who wrote them. Only bubble style can. */
export function useMessageHeadersHidden(): boolean {
  const [messageStyle] = usePreference('chat.message.style')
  const [showMessageHeader] = usePreference('chat.message.show_header')
  return messageStyle === 'bubble' && !showMessageHeader
}
