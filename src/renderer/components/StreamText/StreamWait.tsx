import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { streamFrameService } from '@renderer/services/StreamFrameService'

const fadingWaits = new Map<HTMLElement, DOMRect>()

/** End only the fade that would cover this answer. Other streams may still be waiting. */
export function clearWaitUnderText(range: Range) {
  if (!fadingWaits.size) return
  const text = range.getBoundingClientRect()
  for (const [ghost, wait] of fadingWaits) {
    if (text.left < wait.right && text.right > wait.left && text.top < wait.bottom && text.bottom > wait.top) {
      fadingWaits.delete(ghost)
      ghost.remove()
    }
  }
}

function rose(ctx: CanvasRenderingContext2D, angle: number, still: boolean) {
  const point = (theta: number) => {
    const radius = 26 * Math.cos(3 * theta)
    return [32 + radius * Math.cos(theta), 32 + radius * Math.sin(theta)] as const
  }
  ctx.clearRect(0, 0, 64, 64)
  ctx.beginPath()
  ctx.lineWidth = 2.4
  ctx.globalAlpha = still ? 1 : 0.18
  for (let i = 0; i <= 200; i++) ctx.lineTo(...point((i * Math.PI) / 200))
  ctx.stroke()
  if (still) return
  ctx.lineCap = 'round'
  for (let i = 1; i <= 90; i++) {
    const s = i / 90
    const theta = angle - 1.6 * (1 - s)
    ctx.beginPath()
    ctx.moveTo(...point(theta - 1.6 / 90))
    ctx.lineTo(...point(theta))
    ctx.lineWidth = 0.4 + 7 * s ** 0.9
    ctx.globalAlpha = s ** 1.8
    ctx.stroke()
  }
}

export function StreamWait({ label }: { label?: string }) {
  const { t } = useTranslation()
  const [visible, setVisible] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 300)
    return () => clearTimeout(timer)
  }, [])
  useLayoutEffect(() => {
    const el = ref.current
    const canvas = el?.querySelector('canvas')
    if (!el || !canvas || !window.matchMedia || !el.animate) return
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.scale(canvas.width / 64, canvas.height / 64)
    const draw = (now: number) => {
      ctx.strokeStyle = getComputedStyle(el).color
      rose(ctx, now / 500, motion.matches)
      if (!motion.matches) streamFrameService.request(draw)
    }
    const start = () => draw(performance.now())
    start()
    motion.addEventListener('change', start)
    if (!motion.matches) {
      const entry = { duration: 280, easing: 'cubic-bezier(0,0,.2,1)' }
      el.animate([{ opacity: 0 }, { opacity: 1 }], entry)
      canvas.animate([{ transform: 'scale(.9)' }, { transform: 'scale(1)' }], entry)
    }
    return () => {
      motion.removeEventListener('change', start)
      streamFrameService.cancel(draw)
      if (motion.matches || !el.isConnected) return
      const rect = el.getBoundingClientRect()
      if (!rect.width) return
      const ghost = el.cloneNode(true) as HTMLElement
      ghost.setAttribute('aria-hidden', 'true')
      ghost.querySelector('canvas')?.getContext('2d')?.drawImage(canvas, 0, 0)
      Object.assign(ghost.style, {
        position: 'fixed',
        left: rect.left + 'px',
        top: rect.top + 'px',
        pointerEvents: 'none',
        color: getComputedStyle(el).color
      })
      document.body.append(ghost)
      fadingWaits.set(ghost, rect)
      const fade = ghost.animate([{ opacity: getComputedStyle(el).opacity }, { opacity: 0 }], 200)
      fade.onfinish = fade.oncancel = () => {
        fadingWaits.delete(ghost)
        ghost.remove()
      }
    }
  }, [visible])
  return visible ? (
    <div
      ref={ref}
      role="status"
      data-testid="message-status-placeholder"
      className="flex min-h-7 w-fit items-center gap-1.5 py-0.5 text-[13px] leading-5 select-none">
      <canvas aria-hidden="true" width={60} height={60} style={{ width: '1.5em', height: '1.5em' }} />
      <span
        data-testid="message-status-text"
        className="animation-shimmer motion-reduce:animate-none! motion-reduce:text-foreground!"
        style={
          {
            animationDuration: '1.6s',
            '--animation-shimmer-end': 'color-mix(in srgb, var(--foreground) 70%, var(--muted-foreground))'
          } as CSSProperties
        }>
        {label ?? t('stream.thinking')}
      </span>
    </div>
  ) : null
}
