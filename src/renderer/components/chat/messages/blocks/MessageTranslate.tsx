import { Languages, Trash } from 'lucide-react'
import type { FC } from 'react'
import { Fragment } from 'react'
import { useTranslation } from 'react-i18next'

import { Divider, type MarkdownSource, NormalTooltip } from '@cherrystudio/ui'
import { writing } from '@renderer/components/StreamText/settings'
import { StreamText } from '@renderer/components/StreamText/StreamText'
import { StreamWait } from '@renderer/components/StreamText/StreamWait'

import ChatMarkdown from '../markdown/ChatMarkdown'

interface Props {
  block: MarkdownSource & { content: string }
  onDelete?: () => void
}

const MessageTranslate: FC<Props> = ({ block, onDelete }) => {
  const { t } = useTranslation()

  const isAwaitingFirstChunk = !block.content || block.content === t('translate.processing')

  return (
    <Fragment>
      <div className="my-2.5 grid grid-cols-[1fr_auto_1fr] items-center gap-2">
        <Divider className="my-0" aria-hidden />
        <Languages size={14} className="text-muted-foreground" />
        <div className="flex items-center">
          <Divider className="my-0 flex-1" aria-hidden />
          {onDelete && (
            <NormalTooltip content={t('translate.close')} side="top">
              <button
                type="button"
                onClick={onDelete}
                className="flex items-center px-2 text-muted-foreground transition-colors hover:text-foreground">
                <Trash size={14} />
              </button>
            </NormalTooltip>
          )}
        </div>
      </div>
      {isAwaitingFirstChunk && <StreamWait />}
      <StreamText
        source={isAwaitingFirstChunk ? '' : block.content}
        live={block.status === 'streaming' || isAwaitingFirstChunk}
        settings={writing}
        markdown>
        {(shown, busy) => <ChatMarkdown block={{ ...block, content: shown, status: busy ? 'streaming' : 'success' }} />}
      </StreamText>
    </Fragment>
  )
}

export default MessageTranslate
