import { Check } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import CopyIcon from '@renderer/components/icons/CopyIcon'
import { useTemporaryValue } from '@renderer/hooks/useTemporaryValue'
import { toast } from '@renderer/services/toast'

const logger = loggerService.withContext('HtmlArtifactCopyButton')

interface Props {
  source: string
  getSource?: () => string
  disabled?: boolean
  className: string
}

export function HtmlArtifactCopyButton({ source, getSource, disabled, className }: Props) {
  const { t } = useTranslation()
  const [copied, setCopiedTemporarily] = useTemporaryValue(false)
  const label = t('code_block.copy.source')

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(getSource?.() ?? source)
      toast.success(t('code_block.copy.success'))
      setCopiedTemporarily(true)
    } catch (error) {
      logger.error('Failed to copy HTML artifact source', error as Error)
      toast.error(t('code_block.copy.failed'))
      setCopiedTemporarily(false)
    }
  }

  return (
    <Tooltip content={label} delay={500}>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className={className}
        aria-label={label}
        disabled={disabled ?? !source.trim()}
        onClick={handleCopy}>
        {copied ? <Check className="lucide-custom size-3.5 text-success" /> : <CopyIcon className="size-3.5" />}
      </Button>
    </Tooltip>
  )
}
