import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'

import {
  advanceCherryIpRig,
  CHERRY_IP_COLORS,
  CHERRY_IP_SHAPES,
  CHERRY_IP_STAR_PATH,
  CHERRY_IP_VIEWBOX,
  CHERRY_IP_X_EYE_LEFT_PATH,
  CHERRY_IP_X_EYE_RIGHT_PATH,
  type CherryIpColor,
  type CherryIpColorId,
  type CherryIpFrame,
  type CherryIpOutfitId,
  type CherryIpRig,
  type CherryIpState,
  type CherryIpTransform,
  clearCherryIpRigGaze,
  computeCherryIpFrame,
  createCherryIpRig,
  DEFAULT_CHERRY_IP_COLOR,
  type ExtraElementSpec,
  isCherryIpCustomColor,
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

export const CHERRY_IP_OUTFIT_LABEL_KEYS: Record<CherryIpOutfitId, string> = {
  sprout: 'library.config.dialogs.create.avatar_outfits.sprout',
  flame: 'library.config.dialogs.create.avatar_outfits.flame',
  whale: 'library.config.dialogs.create.avatar_outfits.whale',
  orbit: 'library.config.dialogs.create.avatar_outfits.orbit',
  spirit: 'library.config.dialogs.create.avatar_outfits.spirit',
  ghost: 'library.config.dialogs.create.avatar_outfits.ghost',
  spark: 'library.config.dialogs.create.avatar_outfits.spark',
  mochi: 'library.config.dialogs.create.avatar_outfits.mochi',
  visor: 'library.config.dialogs.create.avatar_outfits.visor',
  fox: 'library.config.dialogs.create.avatar_outfits.fox',
  cloud: 'library.config.dialogs.create.avatar_outfits.cloud'
}

export const CHERRY_IP_COLOR_LABEL_KEYS: Record<CherryIpColorId, string> = {
  cherry: 'library.config.dialogs.create.avatar_colors.cherry',
  cobalt: 'library.config.dialogs.create.avatar_colors.cobalt',
  ink: 'library.config.dialogs.create.avatar_colors.ink',
  emerald: 'library.config.dialogs.create.avatar_colors.emerald',
  amber: 'library.config.dialogs.create.avatar_colors.amber',
  violet: 'library.config.dialogs.create.avatar_colors.violet',
  cyan: 'library.config.dialogs.create.avatar_colors.cyan',
  pink: 'library.config.dialogs.create.avatar_colors.pink'
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

function formatSvgTransform(t: CherryIpTransform | undefined): string | undefined {
  if (!t) return undefined
  const parts: string[] = []
  const tx = t.tx ?? 0
  const ty = t.ty ?? 0
  const pivotX = t.pivotX ?? 0
  const pivotY = t.pivotY ?? 0
  const rotate = t.rotate ?? 0
  const sx = t.sx ?? 1
  const sy = t.sy ?? 1
  const hasPivot = pivotX !== 0 || pivotY !== 0

  if (hasPivot) {
    parts.push(`translate(${pivotX + tx} ${pivotY + ty})`)
    if (rotate !== 0) parts.push(`rotate(${rotate})`)
    if (sx !== 1 || sy !== 1) parts.push(sx === sy ? `scale(${sx})` : `scale(${sx} ${sy})`)
    parts.push(`translate(${-pivotX} ${-pivotY})`)
  } else {
    if (tx !== 0 || ty !== 0) parts.push(`translate(${tx} ${ty})`)
    if (rotate !== 0) parts.push(`rotate(${rotate})`)
    if (sx !== 1 || sy !== 1) parts.push(sx === sy ? `scale(${sx})` : `scale(${sx} ${sy})`)
  }

  return parts.length > 0 ? parts.join(' ') : undefined
}

function buildExtraSvgAttrs(spec: ExtraElementSpec): Record<string, string> {
  const attrs: Record<string, string> = {}

  switch (spec.tag) {
    case 'path':
      attrs.d = spec.d
      break
    case 'rect':
      attrs.x = String(spec.x)
      attrs.y = String(spec.y)
      attrs.width = String(spec.width)
      attrs.height = String(spec.height)
      if (spec.rx !== undefined) attrs.rx = String(spec.rx)
      break
    case 'line':
      attrs.x1 = String(spec.x1)
      attrs.y1 = String(spec.y1)
      attrs.x2 = String(spec.x2)
      attrs.y2 = String(spec.y2)
      break
    case 'circle':
      attrs.cx = String(spec.cx)
      attrs.cy = String(spec.cy)
      attrs.r = String(spec.r)
      break
  }

  const { style } = spec
  if (style.fill !== undefined) attrs.fill = style.fill
  if (style.stroke !== undefined) attrs.stroke = style.stroke
  if (style.strokeWidth !== undefined) attrs['stroke-width'] = String(style.strokeWidth)
  if (style.strokeLinecap !== undefined) attrs['stroke-linecap'] = style.strokeLinecap
  if (style.opacity !== undefined) attrs.opacity = String(style.opacity)

  const transform = formatSvgTransform(spec.transform)
  if (transform) attrs.transform = transform

  return attrs
}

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
    const desiredAttrs = buildExtraSvgAttrs(spec)
    // Remove stale attributes from previous shape specs when reusing a node.
    for (let attrIndex = node.attributes.length - 1; attrIndex >= 0; attrIndex -= 1) {
      const attrName = node.attributes[attrIndex].name
      if (!(attrName in desiredAttrs)) {
        node.removeAttribute(attrName)
      }
    }
    for (const [key, val] of Object.entries(desiredAttrs)) {
      if (node.getAttribute(key) !== val) {
        node.setAttribute(key, val)
      }
    }
  }
}

function usePrefersReducedMotion(): boolean {
  const [prefersReducedMotion, setPrefersReducedMotion] = useState<boolean>(() =>
    typeof window !== 'undefined' ? Boolean(window.matchMedia?.(REDUCED_MOTION_QUERY).matches) : false
  )

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return
    const mediaQuery = window.matchMedia(REDUCED_MOTION_QUERY)
    setPrefersReducedMotion(mediaQuery.matches)

    const onChange = (event: MediaQueryListEvent) => setPrefersReducedMotion(event.matches)
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', onChange)
      return () => mediaQuery.removeEventListener('change', onChange)
    }
    mediaQuery.addListener?.(onChange)
    return () => mediaQuery.removeListener?.(onChange)
  }, [])

  return prefersReducedMotion
}

export interface CherryIpAvatarProps {
  outfit: CherryIpOutfitId
  color?: CherryIpColor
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
  animated = false,
  eyeTrackMouse = false,
  className
}: CherryIpAvatarProps) {
  const { theme } = useTheme()
  const isDark = theme === ThemeMode.dark
  const prefersReducedMotion = usePrefersReducedMotion()
  const effectiveAnimated = animated && !prefersReducedMotion

  const safeOutfit: CherryIpOutfitId = CHERRY_IP_SHAPES[outfit] ? outfit : 'sprout'
  const safeColor: CherryIpColor =
    isCherryIpCustomColor(color) || CHERRY_IP_COLORS[color] ? color : DEFAULT_CHERRY_IP_COLOR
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
  const wakeLoopRef = useRef<(() => void) | null>(null)

  const rigRef = useRef<CherryIpRig | null>(null)
  if (!rigRef.current) {
    rigRef.current = createCherryIpRig({
      outfit: safeOutfit,
      state,
      numericSize,
      trackMouse: eyeTrackMouse,
      animated: effectiveAnimated
    })
  }

  rigRef.current.numericSize = numericSize
  rigRef.current.trackMouse = eyeTrackMouse
  if (!effectiveAnimated) {
    rigRef.current.shape = safeOutfit
    rigRef.current.state = state
  }

  const applyFrameRef = useRef((frame: CherryIpFrame) => {
    bodyPathRef.current?.setAttribute('d', frame.bodyPath)
    if (extraGRef.current) {
      syncExtraGroup(extraGRef.current, frame.extra)
    }

    if (xEyesGRef.current) {
      xEyesGRef.current.setAttribute('opacity', String(frame.xEyesOpacity))
      const xEyesTransform = formatSvgTransform(frame.xEyesTransform)
      if (xEyesTransform) xEyesGRef.current.setAttribute('transform', xEyesTransform)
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

    const spiritTransform = formatSvgTransform(frame.spiritTransform)
    if (spiritTransform) spiritGRef.current?.setAttribute('transform', spiritTransform)

    accentGRef.current?.setAttribute('opacity', frame.accents.visible ? '1' : '0')
    if (frame.accents.visible) {
      const dots = [dotARef.current, dotBRef.current]
      const stars = [star0Ref.current, star1Ref.current]
      const lines = [line0Ref.current, line1Ref.current]

      for (let i = 0; i < 2; i += 1) {
        const dotSpec = frame.accents.dots[i]
        dots[i]?.setAttribute('opacity', String(dotSpec.opacity))
        const dotTransform = formatSvgTransform(dotSpec.transform)
        if (dotTransform) dots[i]?.setAttribute('transform', dotTransform)

        const starSpec = frame.accents.stars[i]
        stars[i]?.setAttribute('opacity', String(starSpec.opacity))
        const starTransform = formatSvgTransform(starSpec.transform)
        if (starTransform) stars[i]?.setAttribute('transform', starTransform)

        const lineSpec = frame.accents.lines[i]
        lines[i]?.setAttribute('opacity', String(lineSpec.opacity))
        if (lineSpec.d) lines[i]?.setAttribute('d', lineSpec.d)
      }
    }
  })

  // Synchronize rig outfit/state and paint synchronously before browser paint.
  // In static or reduced-motion mode this repaints the full SVG on every prop change;
  // in animated mode it updates outfit/state before populating extra elements and wakes any settled loop.
  useLayoutEffect(() => {
    const rig = rigRef.current
    if (!rig) return

    if (effectiveAnimated) {
      setCherryIpRigOutfit(rig, safeOutfit)
      setCherryIpRigState(rig, state, true)
      rig.dirty = true
      if (extraGRef.current) {
        const frame = computeCherryIpFrame(rig, paletteRef.current, false)
        syncExtraGroup(extraGRef.current, frame.extra)
      }
      wakeLoopRef.current?.()
    } else {
      rig.shape = safeOutfit
      rig.state = state
      rig.dirty = false
      applyFrameRef.current(computeCherryIpFrame(rig, paletteRef.current, true))
    }
  }, [safeOutfit, safeColor, state, isDark, numericSize, effectiveAnimated])

  // Cursor gaze tracking: record raw coordinates passively; layout read is deferred to at most once per rAF.
  useEffect(() => {
    const rig = rigRef.current
    if (!eyeTrackMouse || !effectiveAnimated) {
      if (rig) clearCherryIpRigGaze(rig)
      cursorRef.current.dirty = false
      return
    }

    const recordClientPos = (clientX: number, clientY: number) => {
      cursorRef.current.clientX = clientX
      cursorRef.current.clientY = clientY
      cursorRef.current.dirty = true
      if (rigRef.current) rigRef.current.dirty = true
      wakeLoopRef.current?.()
    }

    const handlePointerMove = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return
      recordClientPos(event.clientX, event.clientY)
    }
    const handleMouseMove = (event: MouseEvent) => recordClientPos(event.clientX, event.clientY)
    const handleRelease = () => {
      if (rigRef.current) {
        clearCherryIpRigGaze(rigRef.current)
        rigRef.current.dirty = true
      }
      cursorRef.current.dirty = false
      wakeLoopRef.current?.()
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
  }, [eyeTrackMouse, effectiveAnimated])

  // Animation loop driven by requestAnimationFrame when effectiveAnimated=true.
  useEffect(() => {
    if (!effectiveAnimated) {
      wakeLoopRef.current = null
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

      if (isCherryIpRigSettled(rig)) {
        return
      }

      rig.dirty = false
      applyFrameRef.current(computeCherryIpFrame(rig, paletteRef.current, false))

      if (!isCherryIpRigSettled(rig)) {
        rafId = requestAnimationFrame(tick)
      }
    }

    const startLoop = () => {
      if (rafId || !inViewport || !pageVisible) return
      const rig = rigRef.current
      if (rig && isCherryIpRigSettled(rig)) return
      last = performance.now()
      rafId = requestAnimationFrame(tick)
    }

    wakeLoopRef.current = startLoop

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
      wakeLoopRef.current = null
      stopLoop()
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      observer?.disconnect()
    }
  }, [effectiveAnimated])

  // Compute deterministic initial frame so static/SSR/test renders are immediately complete.
  const initFrame = computeCherryIpFrame(rigRef.current, palette, true)
  const initSpiritTransform = formatSvgTransform(initFrame.spiritTransform)
  const initXEyesTransform = formatSvgTransform(initFrame.xEyesTransform)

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
        <g ref={spiritGRef} transform={initSpiritTransform}>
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
          <g ref={xEyesGRef} opacity={initFrame.xEyesOpacity} transform={initXEyesTransform}>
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
