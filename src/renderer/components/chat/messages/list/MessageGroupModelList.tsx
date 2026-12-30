import { Sparkle } from 'lucide-react'
import type { FC } from 'react'
import { memo, useCallback } from 'react'
import { useTranslation } from 'react-i18next'

import { RowFlex, SegmentedControl, Tooltip } from '@cherrystudio/ui'
import ModelAvatar from '@renderer/components/Avatar/ModelAvatar'

import type { MessageListItem } from '../types'
import { getMessageListItemModel, isMessageListItemProcessing } from '../utils/messageListItem'

interface MessageGroupModelListProps {
  messages: MessageListItem[]
  selectMessageId: string
  setSelectedMessage: (message: MessageListItem) => void
  displayMode: 'expanded' | 'compact'
}

const MessageGroupModelList: FC<MessageGroupModelListProps> = ({
  messages,
  selectMessageId,
  setSelectedMessage,
  displayMode
}) => {
  const { t } = useTranslation()
  const contextTip = t('chat.message.useful.tip')
  const isCompact = displayMode === 'compact'
  const renderLabel = useCallback(
    (message: MessageListItem) => {
      const isProcessing = isMessageListItemProcessing(message)
      const isSelected = message.id === selectMessageId
      const model = getMessageListItemModel(message)
      const modelName = model?.name || model?.id
      const providerName = message.messageSnapshot?.model?.providerName ?? message.model?.providerName
      const label = modelName && providerName ? `${modelName} | ${providerName}` : modelName
      const avatar = <ModelAvatar className={isProcessing ? 'ring-2 ring-primary/35' : ''} model={model} size={20} />
      const showName = !isCompact || isSelected

      return (
        <SegmentedLabel>
          {showName || !modelName ? (
            avatar
          ) : (
            <Tooltip content={label} delay={600}>
              {avatar}
            </Tooltip>
          )}
          {label && (showName ? <ModelName>{label}</ModelName> : <span className="sr-only">{label}</span>)}
          {message.isActiveBranch && (
            <>
              {' '}
              <Tooltip asChild content={contextTip} delay={600}>
                <span className="inline-flex shrink-0 items-center" data-testid="fold-context-indicator">
                  <Sparkle aria-hidden="true" className="shrink-0" fill="var(--primary)" strokeWidth={0} size={12} />
                </span>
              </Tooltip>
              <span className="sr-only">{contextTip}</span>
            </>
          )}
        </SegmentedLabel>
      )
    },
    [contextTip, isCompact, selectMessageId]
  )

  return (
    <Container>
      <ModelsContainer>
        <SegmentedControl
          className="[&_button]:h-6.5 [&_button]:gap-1 [&_button]:px-2"
          value={selectMessageId}
          onValueChange={(value) => {
            const message = messages.find((message) => message.id === value) as MessageListItem
            setSelectedMessage(message)
          }}
          options={messages.map((message) => ({
            label: renderLabel(message),
            value: message.id
          }))}
          size="sm"
        />
      </ModelsContainer>
    </Container>
  )
}

const Container = ({ className, ...props }: React.ComponentPropsWithoutRef<typeof RowFlex>) => (
  <RowFlex className={['ml-1 flex-1 items-center overflow-hidden', className].filter(Boolean).join(' ')} {...props} />
)

const ModelsContainer = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => {
  return (
    <div
      className={[
        'flex flex-1 flex-row items-center justify-start overflow-x-auto px-1 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
        className
      ]
        .filter(Boolean)
        .join(' ')}
      {...props}
    />
  )
}

const SegmentedLabel = ({ className, ...props }: React.ComponentPropsWithoutRef<'div'>) => (
  <div className={['relative flex items-center gap-[5px] py-0.5', className].filter(Boolean).join(' ')} {...props} />
)

const ModelName = ({ className, ...props }: React.ComponentPropsWithoutRef<'span'>) => (
  <span className={['font-medium text-xs', className].filter(Boolean).join(' ')} {...props} />
)

export default memo(MessageGroupModelList)
