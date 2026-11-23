import { useTranslation } from 'react-i18next'

import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ScrollArea
} from '@cherrystudio/ui'
import { useExitPresence } from '@renderer/hooks/useExitPresence'

export interface AssistantPresetPreviewDialogPreset {
  description?: string
  emoji?: string
  group?: string[]
  name: string
  prompt?: string
}

interface Props {
  preset: AssistantPresetPreviewDialogPreset | null
  open: boolean
  adding?: boolean
  addedAssistantId?: string
  onOpenChange: (open: boolean) => void
  onAdd: () => Promise<void> | void
  onOpenChat?: (assistantId: string) => void
  onReturnFocus?: () => void
}

export function AssistantPresetPreviewDialog({
  preset,
  open,
  adding = false,
  addedAssistantId,
  onOpenChange,
  onAdd,
  onOpenChat,
  onReturnFocus
}: Props) {
  const { t } = useTranslation()

  const { value: retainedPreset } = useExitPresence(preset)

  if (!retainedPreset) return null

  const description = retainedPreset.description?.trim()
  const prompt = retainedPreset.prompt?.trim()
  const groups = (retainedPreset.group || []).slice(0, 3)
  const isAdded = Boolean(addedAssistantId)

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !adding && onOpenChange(nextOpen)}>
      {/* Fixed height + a single scroll region (the body). The prompt block must NOT scroll on its
          own, or the dialog shows nested scrollbars. */}
      <DialogContent
        onCloseAutoFocus={(event) => {
          if (!onReturnFocus) return
          event.preventDefault()
          onReturnFocus()
        }}
        closeOnOverlayClick={!adding}
        guardDismiss={adding}
        size="xl"
        className="flex h-[min(600px,76vh)] flex-col gap-0 overflow-hidden p-0"
        onPointerDownOutside={(event) => adding && event.preventDefault()}>
        <DialogHeader className="shrink-0 border-b border-border-subtle px-5 pt-5 pr-12 pb-4 text-left">
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-secondary text-base">
              {retainedPreset.emoji || '🤖'}
            </div>
            <div className="min-w-0 pt-0.5">
              <DialogTitle className="truncate">{retainedPreset.name}</DialogTitle>
              {groups.length > 0 && (
                <DialogDescription className="mt-1 flex flex-wrap items-center gap-1">
                  {groups.map((group) => (
                    <Badge
                      key={group}
                      variant="secondary"
                      className="border-0 bg-secondary px-1.5 py-px text-xs text-muted-foreground">
                      {group}
                    </Badge>
                  ))}
                </DialogDescription>
              )}
            </div>
          </div>
        </DialogHeader>

        <ScrollArea type="auto" className="min-h-0 flex-1" contentProps={{ className: 'space-y-5 px-5 py-4' }}>
          {description && (
            <section>
              <div className="mb-2 text-sm text-muted-foreground">
                {t('library.assistant_catalog.preview_description')}
              </div>
              <p className="text-sm leading-relaxed whitespace-pre-wrap text-foreground">{description}</p>
            </section>
          )}

          {prompt && (
            <section>
              <div className="mb-2 text-sm text-muted-foreground">{t('library.assistant_catalog.preview_prompt')}</div>
              <p className="rounded-md border border-border-subtle bg-muted p-4 text-sm leading-relaxed whitespace-pre-wrap text-muted-foreground">
                {prompt}
              </p>
            </section>
          )}
        </ScrollArea>

        <DialogFooter className="shrink-0 border-t border-border-subtle px-5 py-4">
          <Button variant="outline" disabled={adding} onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="emphasis"
            loading={!isAdded && adding}
            disabled={!isAdded && adding}
            onClick={() => {
              if (addedAssistantId) {
                onOpenChat?.(addedAssistantId)
                onOpenChange(false)
              } else {
                void onAdd()
              }
            }}>
            {isAdded ? t('library.assistant_catalog.go_to_chat') : t('library.assistant_catalog.add')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
