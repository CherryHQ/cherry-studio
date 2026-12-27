import { createFileRoute } from '@tanstack/react-router'

import PhoneRemotePage from '@renderer/pages/phoneRemote/PhoneRemotePage'

export const Route = createFileRoute('/app/phone-remote')({
  component: PhoneRemotePage
})
