import { type MouseEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { useProviderMutations } from '@renderer/hooks/useProvider'
import { reauthorizeCherryIn } from '@renderer/services/oauth'
import { toast } from '@renderer/services/toast'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

export function ReauthorizeCherryInButton({ onAuthorized }: { onAuthorized: () => void }) {
  const { t } = useTranslation()
  const { updateApiKeys } = useProviderMutations(SystemProviderIds.cherryin)
  const [isAuthorizing, setIsAuthorizing] = useState(false)

  async function handleClick(event: MouseEvent<HTMLButtonElement>) {
    event.stopPropagation()
    setIsAuthorizing(true)
    try {
      if (await reauthorizeCherryIn(updateApiKeys)) {
        onAuthorized()
        toast.success(t('auth.get_key_success'))
      } else {
        toast.info(t('error.chat.cherryin_keys_unchanged'))
      }
    } catch {
      toast.error(t('settings.provider.oauth.error'))
    } finally {
      setIsAuthorizing(false)
    }
  }

  return (
    <Button type="button" size="sm" variant="outline" loading={isAuthorizing} onClick={handleClick}>
      {t('error.chat.cherryin_reauthorize')}
    </Button>
  )
}
