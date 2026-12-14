import { Copy } from 'lucide-react'
import type { FC } from 'react'

import { Button, ErrorDetails, formatErrorDetails } from '@cherrystudio/ui'
import i18n from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'

interface ErrorFallbackDetailsProps {
  error: unknown
}

const ErrorFallbackDetails: FC<ErrorFallbackDetailsProps> = ({ error }) => (
  <ErrorDetails error={error} label={i18n.t('error.boundary.details')} />
)

const ErrorFallbackCopyButton: FC<ErrorFallbackDetailsProps> = ({ error }) => {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(formatErrorDetails(error))
      toast.success(i18n.t('common.copied'))
    } catch {
      toast.error(i18n.t('common.copy_failed'))
    }
  }

  return (
    <Button type="button" variant="outline" size="sm" onClick={() => void copy()} aria-label={i18n.t('common.copy')}>
      <Copy size={14} />
      {i18n.t('common.copy')}
    </Button>
  )
}

export { ErrorFallbackCopyButton, ErrorFallbackDetails }
