import { TriangleAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { useCommandRuntime } from '@renderer/hooks/command'

interface Props {
  canChangeModel: boolean
  onRemoveImages: () => void
}

export function AgentNonVisionImageNotice({ canChangeModel, onRemoveImages }: Props) {
  const { t } = useTranslation()
  const commandRuntime = useCommandRuntime()

  return (
    <div
      role="status"
      data-ui="agent.composer.non-vision-image-notice"
      className="relative mx-2 mb-1.5 flex flex-wrap items-center gap-2 rounded-2xl border-[0.5px] border-border bg-background/90 p-1.5 pl-3 backdrop-blur">
      <TriangleAlert className="size-3.5 shrink-0 text-warning" aria-hidden />
      <div className="min-w-0 flex-1 basis-48 break-words text-xs leading-snug text-foreground">
        {t('agent.input.non_vision_image.blocked')}
      </div>
      {canChangeModel && (
        <Button type="button" size="sm" onClick={() => commandRuntime.execute('chat.model.select')}>
          {t('chat.input.quota_notice.switch_model')}
        </Button>
      )}
      <Button type="button" size="sm" variant="outline" onClick={onRemoveImages}>
        {t('agent.input.non_vision_image.remove_image')}
      </Button>
    </div>
  )
}
