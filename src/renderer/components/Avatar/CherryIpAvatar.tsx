import { memo, useEffect, useLayoutEffect, useRef } from 'react'

import {
  advanceCherryIpRig,
  CHERRY_IP_COLORS,
  CHERRY_IP_SHAPES,
  CHERRY_IP_STAR_PATH,
  CHERRY_IP_VIEWBOX,
  CHERRY_IP_X_EYE_LEFT_PATH,
  CHERRY_IP_X_EYE_RIGHT_PATH,
  type CherryIpColorId,
  type CherryIpFrame,
  type CherryIpOutfitId,
  type CherryIpRig,
  type CherryIpState,
  clearCherryIpRigGaze,
  computeCherryIpFrame,
  createCherryIpRig,
  DEFAULT_CHERRY_IP_COLOR,
  type ExtraElementSpec,
  isCherryIpRigSettled,
  resolveCherryIpPalette,
  setCherryIpRigGaze,
  setCherryIpRigOutfit,
  setCherryIpRigState
} from '@cherrystudio/cherry-avatar'
import { cn } from '@cherrystudio/ui/lib/utils'
import { useTheme } from '@renderer/hooks/useTheme'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'

export {
  CHERRY_IP_COLORS,
  CHERRY_IP_OUTFITS,
  CHERRY_IP_STATE_META,
  CHERRY_IP_STATES,
  type CherryIpColorMeta,
  type CherryIpOutfitMeta,
  type CherryIpState,
  type CherryIpStateMeta,
  pickRandomCherryIpOutfit
} from '@cherrystudio/cherry-avatar'

const SVG_NS = 'http://www.w3.org/2000/svg'

function syncExtraGroup(group: SVGGElement, specs: ExtraElementSpec[] | undefined): void {
  if (!specs || specs.length === 0) {
    while (group.firstChild) group.removeChild(group.firstChild)
    return
  }
  while (group.children.length > specs.length) {
    group.removeChild(group.lastChild!)
  }
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]
    let node = group.children[i] as SVGElement | undefined
    if (!node || node.tagName.toLowerCase() !== spec.tag) {
      const created = document.createElementNS(SVG_NS, spec.tag)
      if (node) group.replaceChild(created, node)
      else group.appendChild(created)
      node = created
    }
    for (const [key, val] of Object.entries(spec.attrs)) {
      const strVal = String(val)
      if (node.getAttribute(key) !== strVal) {
        node.setAttribute(key, strVal)
      }
    }
  }
}

export interface CherryIpAvatarProps {
  outfit: CherryIpOutfitId
  color?: CherryIpColorId
  state?: CherryIpState
  size?: number | string
  shape?: 'circle' | 'square'
  animated?: boolean
  /** Eyes (and subtle head tilt) smoothly follow the mouse cursor across the window. */
  eyeTrackMouse?: boolean
  className?: string
}

export const CherryIpAvatar = memo(function CherryIpAvatar({
  outfit,
  color = DEFAULT_CHERRY_IP_COLOR,
  state = 'idle',
  size = '100%',
  shape = 'square',
  animated = true,
  eyeTrackMouse = false,
  className
}: CherryIpAvatarProps) {
  const { theme } = useTheme()
  const isDark = theme === ThemeMode.dark
  const safeOutfit: CherryIpOutfitId = CHERRY_IP_SHAPES[outfit] ? outfit : 'sprout'
  const safeColor: CherryIpColorId = CHERRY_IP_COLORS[color] ? color : DEFAULT_CHERRY_IP_COLOR
  const palette = resolveCherryIpPalette(safeColor, isDark)
  const paletteRef = useRef(palette)
  paletteRef.current = palette
  const numericSize = typeof size === 'number' ? size : 64

  const rootRef = useRef<HTMLSpanElement>(null)
  const spiritGRef = useRef<SVGGElement>(null)
  const extraGRef = useRef<SVGGElement>(null)
  const bodyPathRef = useRef<SVGPathElement>(null)
  const blushLRef = useRef<SVGEllipseElement>(null)
  const blushRRef = useRef<SVGEllipseElement>(null)
  const eyeLRef = useRef<SVGPathElement>(null)
  const eyeRRef = useRef<SVGPathElement>(null)
  const xEyesGRef = useRef<SVGGElement>(null)
  const accentGRef = useRef<SVGGElement>(null)
  const dotARef = useRef<SVGCircleElement>(null)
  const dotBRef = useRef<SVGCircleElement>(null)
  const star0Ref = useRef<SVGPathElement>(null)
  const star1Ref = useRef<SVGPathElement>(null)
  const line0Ref = useRef<SVGPathElement>(null)
  const line1Ref = useRef<SVGPathElement>(null)

  const cursorRef = useRef({ clientX: 0, clientY: 0, dirty: false })

  const rigRef = useRef<CherryIpRig | null>(null)
  if (!rigRef.current) {
    rigRef.current = createCherryIpRig({
      outfit: safeOutfit,
      state,
      numericSize,
      trackMouse: eyeTrackMouse,
      animated
    })
  }

  rigRef.current.numericSize = numericSize
  rigRef.current.trackMouse = eyeTrackMouse
  if (!animated) {
    rigRef.current.shape = safeOutfit
    rigRef.current.state = state
  }

  // Sync initial / shape-changed / color-changed silhouette details synchronously before paint.
  useLayoutEffect(() => {
    const rig = rigRef.current
    if (!rig || !extraGRef.current) return
    rig.dirty = true
    const frame = computeCherryIpFrame(rig, paletteRef.current, !animated)
    syncExtraGroup(extraGRef.current, frame.extra)
  }, [safeOutfit, safeColor, isDark, animated])

  // Smoothly pop when switching shapes.
  useEffect(() => {
    const rig = rigRef.current
    if (rig) setCherryIpRigOutfit(rig, safeOutfit)
  }, [safeOutfit])

  // Blend into new task states using closed-form spring transition.
  useEffect(() => {
    const rig = rigRef.current
    if (rig) setCherryIpRigState(rig, state, animated)
  }, [state, animated])

  // Cursor gaze tracking: record raw coordinates passively; layout read is deferred to at most once per rAF.
  useEffect(() => {
    const rig = rigRef.current
    if (!eyeTrackMouse || !animated) {
      if (rig) clearCherryIpRigGaze(rig)
      cursorRef.current.dirty = false
      return
    }

    const recordClientPos = (clientX: number, clientY: number) => {
      cursorRef.current.clientX = clientX
      cursorRef.current.clientY = clientY
      cursorRef.current.dirty = true
    }

    const handlePointerMove = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return
      recordClientPos(event.clientX, event.clientY)
    }
    const handleMouseMove = (event: MouseEvent) => recordClientPos(event.clientX, event.clientY)
    const handleRelease = () => {
      if (rigRef.current) clearCherryIpRigGaze(rigRef.current)
      cursorRef.current.dirty = false
    }

    window.addEventListener('pointermove', handlePointerMove, { passive: true })
    window.addEventListener('mousemove', handleMouseMove, { passive: true })
    document.addEventListener('pointerleave', handleRelease)
    window.addEventListener('blur', handleRelease)
    return () => {
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('pointerleave', handleRelease)
      window.removeEventListener('blur', handleRelease)
    }
  }, [eyeTrackMouse, animated])

  // Animation loop driven by requestAnimationFrame when animated=true.
  useEffect(() => {
    const applyFrame = (frame: CherryIpFrame) => {
      bodyPathRef.current?.setAttribute('d', frame.bodyPath)
      if (extraGRef.current) {
        syncExtraGroup(extraGRef.current, frame.extra)
      }

      if (xEyesGRef.current) {
        xEyesGRef.current.setAttribute('opacity', String(frame.xEyesOpacity))
        xEyesGRef.current.setAttribute('transform', frame.xEyesTransform)
      }

      const eyeOpStr = String(frame.eyeOpacity)
      eyeLRef.current?.setAttribute('opacity', eyeOpStr)
      eyeRRef.current?.setAttribute('opacity', eyeOpStr)
      eyeLRef.current?.setAttribute('d', frame.eyeLPath)
      eyeRRef.current?.setAttribute('d', frame.eyeRPath)

      blushLRef.current?.setAttribute('cx', String(frame.blushL.cx))
      blushLRef.current?.setAttribute('cy', String(frame.blushL.cy))
      blushRRef.current?.setAttribute('cx', String(frame.blushR.cx))
      blushRRef.current?.setAttribute('cy', String(frame.blushR.cy))
      const blushOpStr = String(frame.blushOpacity)
      blushLRef.current?.setAttribute('opacity', blushOpStr)
      blushRRef.current?.setAttribute('opacity', blushOpStr)

      spiritGRef.current?.setAttribute('transform', frame.spiritTransform)

      accentGRef.current?.setAttribute('opacity', frame.accents.visible ? '1' : '0')
      if (frame.accents.visible) {
        const dots = [dotARef.current, dotBRef.current]
        const stars = [star0Ref.current, star1Ref.current]
        const lines = [line0Ref.current, line1Ref.current]

        for (let i = 0; i < 2; i += 1) {
          const dotSpec = frame.accents.dots[i]
          dots[i]?.setAttribute('opacity', String(dotSpec.opacity))
          if (dotSpec.transform) dots[i]?.setAttribute('transform', dotSpec.transform)

          const starSpec = frame.accents.stars[i]
          stars[i]?.setAttribute('opacity', String(starSpec.opacity))
          if (starSpec.transform) stars[i]?.setAttribute('transform', starSpec.transform)

          const lineSpec = frame.accents.lines[i]
          lines[i]?.setAttribute('opacity', String(lineSpec.opacity))
          if (lineSpec.d) lines[i]?.setAttribute('d', lineSpec.d)
        }
      }
    }

    const prefersReducedMotion =
      typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

    if (!animated || prefersReducedMotion) {
      if (rigRef.current) applyFrame(computeCherryIpFrame(rigRef.current, paletteRef.current, true))
      return
    }

    let rafId = 0
    let last = performance.now()
    let inViewport = true
    let pageVisible = typeof document === 'undefined' ? true : !document.hidden

    const stopLoop = () => {
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
    }

    const tick = (now: number) => {
      rafId = 0
      const rig = rigRef.current
      if (!rig || !inViewport || !pageVisible) return

      const dt = (now - last) / 1000
      last = now

      if (rig.trackMouse && cursorRef.current.dirty) {
        cursorRef.current.dirty = false
        const el = rootRef.current
        if (el) {
          const rect = el.getBoundingClientRect()
          if (rect.width > 0 && rect.height > 0) {
            const dx = cursorRef.current.clientX - rect.left - rect.width / 2
            const dy = cursorRef.current.clientY - rect.top - rect.height / 2
            const distance = Math.sqrt(dx * dx + dy * dy + Math.pow(Math.max(55, rect.width * 0.48), 2))
            setCherryIpRigGaze(rig, dx / distance, dy / distance)
          }
        }
      }

      advanceCherryIpRig(rig, dt)

      if (!isCherryIpRigSettled(rig)) {
        rig.dirty = false
        applyFrame(computeCherryIpFrame(rig, paletteRef.current, false))
      }

      rafId = requestAnimationFrame(tick)
    }

    const startLoop = () => {
      if (rafId || !inViewport || !pageVisible) return
      last = performance.now()
      rafId = requestAnimationFrame(tick)
    }

    const handleVisibilityChange = () => {
      pageVisible = !document.hidden
      if (pageVisible) startLoop()
      else stopLoop()
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)

    let observer: IntersectionObserver | undefined
    const rootEl = rootRef.current
    if (rootEl && typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(
        (entries) => {
          const entry = entries[0]
          if (!entry) return
          inViewport = entry.isIntersecting
          if (inViewport) startLoop()
          else stopLoop()
        },
        { threshold: 0.01 }
      )
      observer.observe(rootEl)
    }

    startLoop()
    return () => {
      stopLoop()
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      observer?.disconnect()
    }
  }, [animated])

  // Compute deterministic initial frame so static/SSR/test renders are immediately complete.
  const initFrame = computeCherryIpFrame(rigRef.current, palette, true)

  return (
    <span
      ref={rootRef}
      data-cherry-ip-outfit={safeOutfit}
      data-cherry-ip-color={safeColor}
      data-cherry-ip-state={state}
      style={{ width: size, height: size }}
      className={cn(
        'inline-flex shrink-0 items-center justify-center overflow-visible select-none',
        shape === 'circle' ? 'rounded-full' : 'rounded-[24%]',
        className
      )}>
      <svg
        viewBox={CHERRY_IP_VIEWBOX}
        style={{ width: '100%', height: '100%' }}
        className="block overflow-visible"
        aria-hidden="true">
        <g ref={spiritGRef} transform={initFrame.spiritTransform}>
          <g key={safeOutfit} ref={extraGRef} />
          <path ref={bodyPathRef} d={initFrame.bodyPath} fill={palette.body} />
          <ellipse
            ref={blushLRef}
            cx={initFrame.blushL.cx}
            cy={initFrame.blushL.cy}
            rx={8.5}
            ry={4.8}
            fill={palette.blush}
            opacity={initFrame.blushOpacity}
          />
          <ellipse
            ref={blushRRef}
            cx={initFrame.blushR.cx}
            cy={initFrame.blushR.cy}
            rx={8.5}
            ry={4.8}
            fill={palette.blush}
            opacity={initFrame.blushOpacity}
          />
          <path ref={eyeLRef} d={initFrame.eyeLPath} fill={palette.eye} opacity={initFrame.eyeOpacity} />
          <path ref={eyeRRef} d={initFrame.eyeRPath} fill={palette.eye} opacity={initFrame.eyeOpacity} />
          <g ref={xEyesGRef} opacity={initFrame.xEyesOpacity} transform={initFrame.xEyesTransform}>
            <path
              d={CHERRY_IP_X_EYE_LEFT_PATH}
              fill="none"
              stroke={palette.eye}
              strokeWidth={6}
              strokeLinecap="round"
            />
            <path
              d={CHERRY_IP_X_EYE_RIGHT_PATH}
              fill="none"
              stroke={palette.eye}
              strokeWidth={6}
              strokeLinecap="round"
            />
          </g>
        </g>

        {/* Action micro-accents */}
        <g ref={accentGRef} aria-hidden="true" opacity={0}>
          <circle ref={dotARef} r={3.6} fill={palette.prop} opacity={0} />
          <circle ref={dotBRef} r={5.3} fill={palette.prop} opacity={0} />
          <path ref={star0Ref} d={CHERRY_IP_STAR_PATH} fill="#FFB62E" opacity={0} />
          <path ref={star1Ref} d={CHERRY_IP_STAR_PATH} fill="#FFB62E" opacity={0} />
          <path ref={line0Ref} stroke={palette.prop} strokeWidth={4.2} strokeLinecap="round" fill="none" opacity={0} />
          <path ref={line1Ref} stroke={palette.prop} strokeWidth={4.2} strokeLinecap="round" fill="none" opacity={0} />
        </g>
      </svg>
    </span>
  )
})
