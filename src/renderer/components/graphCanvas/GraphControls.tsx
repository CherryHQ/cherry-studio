import { Maximize2, Minus, Plus } from 'lucide-react'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

interface GraphControlsProps {
  readonly onZoomIn: () => void
  readonly onZoomOut: () => void
  readonly onFitView: () => void
  readonly className?: string
}

const GraphControls = ({ onZoomIn, onZoomOut, onFitView, className }: GraphControlsProps) => {
  const { t } = useTranslation()

  return (
    <div
      className={cn(
        'absolute bottom-4 left-4 z-10 flex flex-col overflow-hidden rounded-md border border-border bg-card shadow-sm',
        className
      )}
      data-testid="graph-controls"
      role="group"
      aria-label={t('graph.controls.label', { defaultValue: 'Graph controls' })}>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="size-7 rounded-none border-b border-border-subtle"
        aria-label={t('preview.zoom_in', { defaultValue: 'Zoom In' })}
        title={t('preview.zoom_in', { defaultValue: 'Zoom In' })}
        onClick={onZoomIn}>
        <Plus className="size-3.5" aria-hidden="true" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="size-7 rounded-none border-b border-border-subtle"
        aria-label={t('preview.zoom_out', { defaultValue: 'Zoom Out' })}
        title={t('preview.zoom_out', { defaultValue: 'Zoom Out' })}
        onClick={onZoomOut}>
        <Minus className="size-3.5" aria-hidden="true" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="size-7 rounded-none"
        aria-label={t('graph.controls.fit_view', { defaultValue: 'Fit View' })}
        title={t('graph.controls.fit_view', { defaultValue: 'Fit View' })}
        onClick={onFitView}>
        <Maximize2 className="size-3.5" aria-hidden="true" />
      </Button>
    </div>
  )
}

export default memo(GraphControls)
