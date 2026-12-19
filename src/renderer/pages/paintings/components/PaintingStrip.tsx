import { TriangleAlert, Loader2, Plus, Trash2 } from 'lucide-react'
import type { FC, UIEventHandler } from 'react'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { useCache } from '@data/hooks/useCache'

import { usePaintingFileDisplayUrl } from '../hooks/usePaintingFileDisplayUrl'
import type { PaintingStripEntry } from '../hooks/usePaintingHistory'
import type { PaintingData } from '../model/types/paintingData'
import { paintingClasses } from '../paintingPrimitives'
import { isSvgPaintingFile } from '../utils/paintingSvgFile'
import PaintingSkeletonSurface from './PaintingSkeletonSurface'

interface PaintingStripProps {
  selectedPaintingId?: string
  /** Id of the painting with an in-flight generation, or undefined when idle. */
  runningPaintingId?: string
  items: PaintingStripEntry[]
  hasMore: boolean
  loadMore: () => void
  onDeletePainting: (painting: PaintingData) => void | Promise<void>
  onSelectPainting: (painting: PaintingData) => void
  onAddPainting: () => void
  adding?: boolean
}

const PaintingStripItem: FC<{
  painting: PaintingStripEntry
  selected: boolean
  loading: boolean
  onDelete: (painting: PaintingStripEntry) => void
  onSelect: (painting: PaintingStripEntry) => void
  selectLabel: string
  deleteLabel: string
}> = ({ painting, selected, loading, onDelete, onSelect, selectLabel, deleteLabel }) => {
  // Layered SVG output ships with a raster preview; it makes the cheaper thumbnail.
  const previewFile = painting.files?.find((file) => !isSvgPaintingFile(file)) ?? painting.files?.[0]
  const [generation] = useCache(`painting.generation.${painting.id}`)
  const previewUrl = usePaintingFileDisplayUrl(previewFile)

  return (
    <div className={cn(paintingClasses.historyItem, selected && paintingClasses.historyItemActive)}>
      <button
        type="button"
        className="absolute inset-0 z-0 rounded-[12px]"
        aria-label={selectLabel}
        onClick={() => onSelect(painting)}>
        <span className="pointer-events-none absolute inset-0 overflow-hidden rounded-[12px]">
          {previewUrl ? (
            <img src={previewUrl} alt="" className="h-full w-full object-cover" />
          ) : loading ? (
            <div className="size-full bg-background">
              <PaintingSkeletonSurface />
            </div>
          ) : generation?.failedDownloads?.length ? (
            <span className="flex size-full items-center justify-center bg-muted/60 text-muted-foreground">
              <TriangleAlert className="size-4" aria-hidden />
            </span>
          ) : (
            <span className="block size-full bg-muted/60" aria-hidden />
          )}
        </span>
      </button>

      {selected && (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 z-10 rounded-[12px] ring-1 ring-muted-foreground/55 ring-inset"
        />
      )}

      {loading && previewFile && (
        <span className="pointer-events-none absolute inset-x-1 bottom-1 z-10 h-1 overflow-hidden rounded-full bg-black/10">
          <span className="block h-full w-5 animate-[painting-history-loading_1.2s_ease-in-out_infinite] rounded-full bg-foreground/70" />
        </span>
      )}

      <button
        type="button"
        aria-label={deleteLabel}
        className={paintingClasses.historyDelete}
        onClick={(event) => {
          event.stopPropagation()
          onDelete(painting)
        }}>
        <Trash2 className="size-3" />
      </button>
    </div>
  )
}

const PaintingStrip: FC<PaintingStripProps> = ({
  selectedPaintingId,
  runningPaintingId,
  items,
  hasMore,
  loadMore,
  onDeletePainting,
  onSelectPainting,
  onAddPainting,
  adding = false
}) => {
  const { t } = useTranslation()
  const stripRef = useRef<HTMLDivElement>(null)
  const handleScroll: UIEventHandler<HTMLDivElement> = (event) => {
    const target = event.currentTarget
    if (target.scrollTop + target.clientHeight >= target.scrollHeight - 120) {
      loadMore()
    }
  }

  useEffect(() => {
    const strip = stripRef.current
    if (hasMore && strip && strip.scrollHeight <= strip.clientHeight) {
      loadMore()
    }
  }, [hasMore, items.length, loadMore])

  return (
    <>
      <div ref={stripRef} className={paintingClasses.historyStrip} onScroll={handleScroll}>
        <Tooltip content={t('paintings.button.new.image')} placement="right" delay={500}>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className={paintingClasses.historyAddButton}
            aria-label={t('paintings.button.new.image')}
            onClick={onAddPainting}
            disabled={adding}
            loading={adding}>
            <Plus className="size-4" />
          </Button>
        </Tooltip>
        {items.map((painting) => (
          <PaintingStripItem
            key={painting.id}
            painting={painting}
            selected={painting.id === selectedPaintingId}
            loading={painting.id === runningPaintingId}
            onDelete={(painting) => void onDeletePainting(painting)}
            onSelect={onSelectPainting}
            selectLabel={t('paintings.button.select.image')}
            deleteLabel={t('paintings.button.delete.image.label')}
          />
        ))}
        {hasMore && <Loader2 className="mx-auto size-4 shrink-0 animate-spin text-foreground-tertiary" aria-hidden />}
      </div>

      <style>{`
        @keyframes painting-history-loading {
          0% { transform: translateX(-150%); }
          100% { transform: translateX(260%); }
        }
      `}</style>
    </>
  )
}

export default PaintingStrip
