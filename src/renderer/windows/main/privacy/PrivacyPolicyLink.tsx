import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { useAppEdition } from '@renderer/hooks/useAppEdition'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'

const PRIVACY_POLICY_URLS = {
  cn: 'https://cherryai.com.cn/legal/cherrystudio/privacy',
  global: 'https://cherryai.com/legal/cherrystudio/privacy'
}

export function PrivacyPolicyLink({ children, className }: { children: string; className: string }) {
  const { t } = useTranslation()
  const edition = useAppEdition()

  const openPolicy = async () => {
    try {
      await openExternalWebsite(PRIVACY_POLICY_URLS[edition])
    } catch {
      toast.error(t('privacy_policy.load_failed'))
    }
  }

  return (
    <Button type="button" variant="link" className={className} onClick={openPolicy}>
      {children}
    </Button>
  )
}
