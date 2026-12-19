import type { FC } from 'react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import ReactPlayer from 'react-player'

import { loggerService } from '@renderer/services/LoggerService'
import { isHttpUrl } from '@shared/utils/url'

const logger = loggerService.withContext('MessageVideo')

interface Props {
  url?: string
  filePath?: string
  videoPath?: string
  startTime?: number
}

function LocalVideo({ src, startTime }: { src: string; startTime?: number }) {
  const playerRef = useRef<HTMLVideoElement | null>(null)
  const [failed, setFailed] = useState(false)
  const { t } = useTranslation()

  if (failed) {
    return <div className="text-white">{t('message.video.error.local_file_missing')}</div>
  }

  const handleReady = () => {
    const start = Math.floor(startTime ?? 0)
    if (playerRef.current) {
      playerRef.current.currentTime = start
    }
  }

  return (
    <ReactPlayer
      ref={playerRef}
      style={{
        height: '100%',
        width: '100%'
      }}
      src={src}
      controls
      onReady={handleReady}
      onError={() => setFailed(true)}
    />
  )
}

const MessageVideo: FC<Props> = ({ url, filePath, videoPath, startTime }) => {
  const { t } = useTranslation()

  logger.debug(`MessageVideo: ${JSON.stringify({ url, filePath, videoPath, startTime })}`)

  if (!url && !filePath) {
    return null
  }

  const renderVideo = () => {
    if (filePath) {
      const src = `file://${videoPath ?? filePath}`
      return <LocalVideo key={src} src={src} startTime={startTime} />
    }

    if (url && isHttpUrl(url)) {
      return (
        <ReactPlayer
          style={{
            height: '100%',
            width: '100%'
          }}
          src={url}
          controls
        />
      )
    }

    logger.warn(`Unsupported video or missing necessary data.`)
    return <div className="text-white">{t('message.video.error.unsupported_type')}</div>
  }

  return <div className="aspect-video h-auto w-full max-w-140 bg-black">{renderVideo()}</div>
}

export default MessageVideo
