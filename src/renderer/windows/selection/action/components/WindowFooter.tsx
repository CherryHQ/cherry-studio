import { CircleX, Copy, Loader2, Pause } from 'lucide-react'
import type { FC, ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'
import { useHotkeys } from 'react-hotkeys-hook'
import { useTranslation } from 'react-i18next'

import RefreshIcon from '@renderer/components/icons/RefreshIcon'
import { useTimer } from '@renderer/hooks/useTimer'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'

interface FooterProps {
  children?: ReactNode
  content?: string
  loading?: boolean
  onPause?: () => void
  onRegenerate?: () => void
}

const WindowFooter: FC<FooterProps> = ({ children, content = '', loading = false, onPause, onRegenerate }) => {
  const { t } = useTranslation()

  const [isWindowFocus, setIsWindowFocus] = useState(true)
  const [isCopyHovered, setIsCopyHovered] = useState(false)
  const [isEscHovered, setIsEscHovered] = useState(false)
  const [isRegenerateHovered, setIsRegenerateHovered] = useState(false)
  const [isContainerHovered, setIsContainerHovered] = useState(false)
  const [isShowMe, setIsShowMe] = useState(true)
  const footerRef = useRef<HTMLDivElement>(null)
  const hideTimerRef = useRef<NodeJS.Timeout | null>(null)
  const { setTimeoutTimer } = useTimer()

  useEffect(() => {
    window.addEventListener('focus', handleWindowFocus)
    window.addEventListener('blur', handleWindowBlur)

    return () => {
      window.removeEventListener('focus', handleWindowFocus)
      window.removeEventListener('blur', handleWindowBlur)
      if (hideTimerRef.current) {
        clearTimeout(hideTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    hideTimerRef.current = setTimeout(() => {
      setIsShowMe(false)
      hideTimerRef.current = null
    }, 3000)

    return () => {
      if (hideTimerRef.current) {
        clearTimeout(hideTimerRef.current)
      }
    }
  }, [])

  const showMePeriod = () => {
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current)
    }

    setIsShowMe(true)
    hideTimerRef.current = setTimeout(() => {
      setIsShowMe(false)
      hideTimerRef.current = null
    }, 2000)
  }

  useHotkeys('c', () => {
    showMePeriod()
    handleCopy()
  })

  useHotkeys('r', () => {
    showMePeriod()
    handleRegenerate()
  })

  // Enable form tags so Escape still closes/pauses while the ask-input field
  // is focused; 'c' and 'r' stay input-safe so typing them is unaffected.
  useHotkeys(
    'esc',
    () => {
      showMePeriod()
      handleEsc()
    },
    { enableOnFormTags: ['INPUT'] }
  )

  const handleEsc = () => {
    setIsEscHovered(true)
    setTimeoutTimer(
      'handleEsc',
      () => {
        setIsEscHovered(false)
      },
      200
    )

    if (loading && onPause) {
      onPause()
    } else {
      void ipcApi.request('window.close')
    }
  }

  // Match the action visibility rule while the last words are still being displayed.
  const resultBusy = () =>
    loading ||
    !!footerRef.current?.closest('[data-stream-result]')?.querySelector('[data-stream-text][aria-busy="true"]')

  const handleRegenerate = () => {
    if (!onRegenerate || resultBusy()) return
    setIsRegenerateHovered(true)
    setTimeoutTimer(
      'handleRegenerate_1',
      () => {
        setIsRegenerateHovered(false)
      },
      200
    )

    setTimeoutTimer('handleRegenerate_2', onRegenerate, 200)
  }

  const handleCopy = () => {
    if (!content || resultBusy()) return

    navigator.clipboard
      .writeText(content)
      .then(() => {
        toast.success(t('message.copy.success'))
        setIsCopyHovered(true)
        setTimeoutTimer(
          'handleCopy',
          () => {
            setIsCopyHovered(false)
          },
          200
        )
      })
      .catch(() => {
        toast.error(t('message.copy.failed'))
      })
  }

  const handleWindowFocus = () => {
    setIsWindowFocus(true)
  }

  const handleWindowBlur = () => {
    setIsWindowFocus(false)
  }

  const footerButtonClassName = (enabled: boolean, hovered: boolean, danger = false) =>
    cn(
      'flex h-[22px] min-w-0 cursor-pointer flex-row items-center gap-1.5 overflow-hidden rounded bg-muted px-2 text-xs text-ellipsis whitespace-nowrap text-muted-foreground transition-colors select-none [&_.btn-icon]:shrink-0',
      enabled ? 'opacity-100' : 'opacity-20',
      danger
        ? 'hover:text-error hover:[&_.btn-icon]:text-error'
        : 'hover:text-foreground hover:[&_.btn-icon]:text-foreground',
      hovered && (danger ? 'text-error [&_.btn-icon]:text-error' : 'text-foreground [&_.btn-icon]:text-foreground')
    )

  return (
    <div
      ref={footerRef}
      onMouseEnter={() => setIsContainerHovered(true)}
      onMouseLeave={() => setIsContainerHovered(false)}
      className={cn(
        'absolute bottom-0 left-1/2 flex h-8 w-[calc(100%-16px)] max-w-[480px] -translate-x-1/2 flex-row items-center justify-center rounded-lg px-2 py-1.5 backdrop-blur-sm transition-opacity duration-300 focus-within:opacity-100',
        isShowMe || isContainerHovered ? 'opacity-100' : 'opacity-0'
      )}>
      <div className="flex max-w-full min-w-0 flex-row items-center justify-center gap-1.5 text-xs text-muted-foreground">
        <button
          type="button"
          onClick={handleEsc}
          className={footerButtonClassName(isWindowFocus, isEscHovered, loading)}>
          {loading ? (
            <>
              <span className="relative size-4 shrink-0">
                <Pause size={14} className="btn-icon absolute top-px left-px text-error" />
                <Loader2 className="btn-icon absolute top-0 left-0 size-4 animate-spin text-error" />
              </span>
              <span className="truncate">{t('selection.action.window.esc_stop')}</span>
            </>
          ) : (
            <>
              <CircleX size={14} className="btn-icon" />
              <span className="truncate">{t('selection.action.window.esc_close')}</span>
            </>
          )}
        </button>
        {onRegenerate && (
          <button
            type="button"
            data-stream-action=""
            disabled={loading}
            onClick={handleRegenerate}
            className={footerButtonClassName(isWindowFocus, isRegenerateHovered)}>
            <RefreshIcon size={14} className="btn-icon" />
            <span className="truncate">{t('selection.action.window.r_regenerate')}</span>
          </button>
        )}
        <button
          type="button"
          data-stream-action=""
          disabled={loading}
          onClick={handleCopy}
          className={footerButtonClassName(isWindowFocus && !!content, isCopyHovered)}>
          <Copy size={14} className="btn-icon" />
          <span className="truncate">{t('selection.action.window.c_copy')}</span>
        </button>
        {children}
      </div>
    </div>
  )
}

export default WindowFooter
