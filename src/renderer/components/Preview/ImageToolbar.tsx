import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Scan, ZoomIn, ZoomOut } from 'lucide-react'
import { type KeyboardEvent, memo, useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'

import ResetIcon from '@renderer/components/icons/ResetIcon'
import { classNames } from '@renderer/utils/style'

import ImageToolButton from './ImageToolButton'

interface ImageToolbarProps {
  pan: (dx: number, dy: number, absolute?: boolean) => void
  zoom: (delta: number, absolute?: boolean) => void
  dialog: () => void
  enablePanZoom?: boolean
  className?: string
}

const ImageToolbar = ({ pan, zoom, dialog, enablePanZoom = true, className }: ImageToolbarProps) => {
  const { t } = useTranslation()
  const [activeIndex, setActiveIndex] = useState(0)

  // 定义平移距离
  const panDistance = 20

  // 定义缩放增量
  const zoomDelta = 0.1

  const handleReset = useCallback(() => {
    pan(0, 0, true)
    zoom(1, true)
  }, [pan, zoom])

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
    const currentIndex = buttons.findIndex((button) => button === event.target)
    if (currentIndex < 0) return

    let nextIndex: number
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowUp':
        nextIndex = (currentIndex + buttons.length - 1) % buttons.length
        break
      case 'ArrowRight':
      case 'ArrowDown':
        nextIndex = (currentIndex + 1) % buttons.length
        break
      case 'Home':
        nextIndex = 0
        break
      case 'End':
        nextIndex = buttons.length - 1
        break
      default:
        return
    }

    event.preventDefault()
    event.stopPropagation()
    buttons[nextIndex]?.focus()
  }

  return (
    <div
      className={classNames(
        'preview-toolbar absolute right-[1em] bottom-[1em] z-[5] flex flex-col items-center gap-1',
        className
      )}
      role="toolbar"
      aria-label={t('preview.label')}
      onKeyDown={handleKeyDown}
      onFocus={({ currentTarget, target }) => {
        if (!enablePanZoom || !(target instanceof HTMLButtonElement)) return
        const index = Array.from(currentTarget.querySelectorAll('button')).indexOf(target)
        if (index >= 0) setActiveIndex(index)
      }}>
      {enablePanZoom ? (
        <>
          {/* Up */}
          <div className="flex w-full justify-center gap-1">
            <div className="flex-1" />
            <ImageToolButton
              label={t('preview.pan_up')}
              icon={<ChevronUp size={'1rem'} />}
              onClick={() => pan(0, -panDistance)}
              tabIndex={activeIndex === 0 ? 0 : -1}
            />
            <ImageToolButton
              label={t('preview.dialog')}
              showTooltip
              icon={<Scan size={'1rem'} />}
              onClick={dialog}
              tabIndex={activeIndex === 1 ? 0 : -1}
            />
          </div>

          {/* Left, Reset, Right */}
          <div className="flex w-full justify-center gap-1">
            <ImageToolButton
              label={t('preview.pan_left')}
              icon={<ChevronLeft size={'1rem'} />}
              onClick={() => pan(-panDistance, 0)}
              tabIndex={activeIndex === 2 ? 0 : -1}
            />
            <ImageToolButton
              label={t('preview.reset')}
              icon={<ResetIcon size={'1rem'} />}
              onClick={handleReset}
              tabIndex={activeIndex === 3 ? 0 : -1}
            />
            <ImageToolButton
              label={t('preview.pan_right')}
              icon={<ChevronRight size={'1rem'} />}
              onClick={() => pan(panDistance, 0)}
              tabIndex={activeIndex === 4 ? 0 : -1}
            />
          </div>

          {/* Down, Zoom */}
          <div className="flex w-full justify-center gap-1">
            <ImageToolButton
              label={t('preview.zoom_out')}
              icon={<ZoomOut size={'1rem'} />}
              onClick={() => zoom(-zoomDelta)}
              tabIndex={activeIndex === 5 ? 0 : -1}
            />
            <ImageToolButton
              label={t('preview.pan_down')}
              icon={<ChevronDown size={'1rem'} />}
              onClick={() => pan(0, panDistance)}
              tabIndex={activeIndex === 6 ? 0 : -1}
            />
            <ImageToolButton
              label={t('preview.zoom_in')}
              icon={<ZoomIn size={'1rem'} />}
              onClick={() => zoom(zoomDelta)}
              tabIndex={activeIndex === 7 ? 0 : -1}
            />
          </div>
        </>
      ) : (
        <div className="flex w-full justify-center gap-1">
          <ImageToolButton label={t('preview.dialog')} showTooltip icon={<Scan size={'1rem'} />} onClick={dialog} />
        </div>
      )}
    </div>
  )
}

export default memo(ImageToolbar)
