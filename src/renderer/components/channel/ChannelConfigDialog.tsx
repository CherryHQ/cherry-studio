import type { ReactNode } from 'react'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  HelpTooltip,
  Input,
  Label,
  ScrollArea
} from '@cherrystudio/ui'
import { getChannelTypeIcon } from '@renderer/utils/agentSession'
import { cn } from '@renderer/utils/style'

import { getFormForType, WeChatForm } from './ChannelForms'
import { AVAILABLE_CHANNELS, type ChannelData, type ChannelFormProps } from './channelTypes'

type ChannelConfigDialogProps = Omit<ChannelFormProps, 'channel'> & {
  open: boolean
  channel: ChannelData | null
  onClose: () => void
  /** Settings' Agent binding and workspace, between the name and the platform fields. */
  children?: ReactNode
  footer?: ReactNode
  onConfirm?: () => void
  /** Called when a WeChat QR login is abandoned before it completes. */
  onRemove?: () => void
}

/** Per-channel configuration: platform header, name, and the platform's own form. */
export function ChannelConfigDialog({
  open,
  channel,
  onClose,
  settingsLayout = false,
  children,
  footer,
  onConfirm,
  onRemove,
  ...formProps
}: ChannelConfigDialogProps) {
  const { t } = useTranslation()
  const [name, setName] = useState('')
  const nameId = useId()
  const [loginStatusContainer, setLoginStatusContainer] = useState<HTMLDivElement | null>(null)
  // Keeps the last channel on screen while the dialog animates closed.
  const lastChannelRef = useRef<ChannelData | null>(channel)
  if (channel) lastChannelRef.current = channel
  const renderedChannel = channel ?? (!open ? lastChannelRef.current : null)

  const channelId = channel?.id
  const savedName = channel?.name
  useEffect(() => {
    if (open && savedName !== undefined) setName(savedName)
  }, [open, channelId, savedName])

  const saveName = () => {
    if (channel && name.trim() && name.trim() !== channel.name) {
      formProps.onConfigChange({ name: name.trim() })
    }
  }

  const platform = AVAILABLE_CHANNELS.find((item) => item.type === renderedChannel?.type)
  const icon = getChannelTypeIcon(renderedChannel?.type)
  const FormComponent = renderedChannel ? getFormForType(renderedChannel.type) : null
  const compactWeChat = settingsLayout && renderedChannel?.type === 'wechat'
  const description = platform ? t(platform.description) : undefined

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <DialogContent
        guardDismiss
        className={cn(
          'flex max-h-[calc(100dvh-2rem)] max-w-125 flex-col gap-4',
          settingsLayout ? 'overflow-visible' : 'overflow-hidden'
        )}
        closeLabel={t('common.close')}>
        {renderedChannel && (
          <>
            <DialogHeader
              className={cn('shrink-0 flex-row items-center gap-2.5 space-y-0 text-left', settingsLayout && 'pr-8')}>
              {icon && <img src={icon} alt="" className="size-6 shrink-0 rounded object-contain" />}
              <div className="min-w-0">
                <div className={cn(settingsLayout && 'flex flex-wrap items-center gap-x-2 gap-y-1')}>
                  <DialogTitle className="text-base">
                    {platform ? t(platform.titleKey) : renderedChannel.name}
                  </DialogTitle>
                  {settingsLayout && description && <HelpTooltip content={description} placement="right" />}
                  {compactWeChat && <div ref={setLoginStatusContainer} className="flex items-center" />}
                </div>
                {description && (
                  <DialogDescription className={settingsLayout ? 'sr-only' : 'text-xs'}>
                    {description}
                  </DialogDescription>
                )}
              </div>
            </DialogHeader>
            <ScrollArea contentProps={{ className: 'flex flex-col gap-4' }} className="min-h-0">
              <div
                className={
                  settingsLayout
                    ? 'grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-center gap-x-4 gap-y-2 border-b border-border-subtle pb-4'
                    : 'contents'
                }>
                <div className={settingsLayout ? 'contents' : undefined}>
                  <Label
                    htmlFor={nameId}
                    className={settingsLayout ? 'font-normal text-sm' : 'mb-1 block font-normal text-xs'}>
                    {t('common.name')}
                  </Label>
                  <Input
                    id={nameId}
                    autoFocus
                    value={name}
                    onChange={(e) => {
                      formProps.onFieldEdit?.('name')
                      setName(e.target.value)
                    }}
                    onBlur={saveName}
                    onKeyDown={(event) => {
                      if (!onConfirm || event.key !== 'Enter' || event.nativeEvent.isComposing) return
                      event.preventDefault()
                      event.currentTarget.blur()
                      onConfirm()
                    }}
                    className="h-8 min-w-0 text-sm"
                  />
                </div>
                {children}
              </div>
              {compactWeChat ? (
                <div className="min-w-0">
                  <WeChatForm
                    key={renderedChannel.id}
                    {...formProps}
                    channel={renderedChannel}
                    settingsLayout
                    loginStatusContainer={loginStatusContainer}
                    onRemove={onRemove}
                  />
                </div>
              ) : (
                FormComponent && (
                  <FormComponent
                    key={renderedChannel.id}
                    {...formProps}
                    channel={renderedChannel}
                    settingsLayout={settingsLayout}
                    onRemove={onRemove}
                  />
                )
              )}
            </ScrollArea>
            {footer}
            {onConfirm && (
              <DialogFooter>
                <Button type="button" onClick={onConfirm}>
                  {t('common.confirm')}
                </Button>
              </DialogFooter>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
