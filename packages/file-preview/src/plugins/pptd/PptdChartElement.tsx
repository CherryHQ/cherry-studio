import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'

import { buildPptdChartOption } from './pptdChart'
import { pptdBorderSchema, pptdFillSchema, pptdShadowSchema, type PptdChart } from './pptdFormat'
import { pptdColorToCss, pptdFillToCss, type PptdStyleContext } from './pptdStyle'

export function PptdChartElement({
  element,
  context,
  staticPreview = false
}: {
  element: PptdChart
  context: PptdStyleContext
  /** Thumbnail mode: no echarts instance, just a light stand-in. */
  staticPreview?: boolean
}) {
  const { t } = useTranslation()
  const containerRef = useRef<HTMLDivElement>(null)
  const [supported] = useState(() => buildPptdChartOption(element, context) !== null)

  // The chart schema is loose; the frame fields follow the shared schemas.
  const fillResult = pptdFillSchema.safeParse(element.fill)
  const borderResult = pptdBorderSchema.safeParse(element.border)
  const shadowResult = pptdShadowSchema.safeParse(element.shadow)
  const fill = fillResult.success ? fillResult.data : undefined
  const border = borderResult.success ? borderResult.data : undefined
  const shadow = shadowResult.success ? shadowResult.data : undefined
  const frameStyle: CSSProperties = {
    width: '100%',
    height: '100%',
    overflow: 'hidden',
    ...pptdFillToCss(fill, context)
  }
  if (border) {
    frameStyle.border = `${border.width ?? 1}px ${border.style === 'dash' ? 'dashed' : border.style === 'dot' ? 'dotted' : 'solid'} ${
      pptdColorToCss(border.color ?? '#000000', context) ?? '#000000'
    }`
  }
  if (shadow) {
    frameStyle.filter = `drop-shadow(${shadow.offset?.[0] ?? 2}px ${shadow.offset?.[1] ?? 2}px ${shadow.blur}px ${
      pptdColorToCss(shadow.color, context) ?? 'rgba(0,0,0,0.4)'
    })`
  }

  useEffect(() => {
    if (!supported || !containerRef.current) return
    let dispose: (() => void) | undefined
    let cancelled = false
    // Lazy-load echarts so it stays out of the main bundle (spreadsheet pattern).
    void import('./PptdChartRenderer').then((module) => {
      if (cancelled || !containerRef.current) return
      dispose = module.renderPptdChart(element, context, containerRef.current)
    })
    return () => {
      cancelled = true
      dispose?.()
    }
  }, [element, context, supported])

  if (staticPreview) {
    return (
      <div
        className="flex h-full w-full items-center justify-center bg-muted/40 text-xs text-muted-foreground"
        aria-hidden="true">
        {t('file_preview.pptd.chart_thumbnail')}
      </div>
    )
  }

  if (!supported) {
    const types = Array.isArray(element.series)
      ? element.series
          .flatMap((series) =>
            series && typeof series === 'object' && 'type' in series && typeof series.type === 'string' && series.type
              ? [series.type]
              : []
          )
          .join(', ')
      : ''
    return (
      <div
        role="note"
        style={{
          ...frameStyle,
          border: '1px dashed #B45309',
          color: '#B45309',
          fontSize: 11
        }}>
        {t('file_preview.pptd.unsupported_element', { id: element.elementId, type: types || element.elementType })}
      </div>
    )
  }

  return <div ref={containerRef} style={frameStyle} />
}
