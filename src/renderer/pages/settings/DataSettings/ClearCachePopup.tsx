import { DatabaseZap, FolderX, Globe2, LoaderCircle, ScrollText, Trash2 } from 'lucide-react'
import type React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Alert,
  Button,
  Checkbox,
  ControlRow,
  ControlSlot,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { createPopup, popup, type PopupInjectedProps } from '@renderer/services/popup'
import { formatFileSize } from '@renderer/utils/file'
import { cn } from '@renderer/utils/style'
import type { CacheCleanupGroup } from '@shared/types/cacheCleanup'
import { CACHE_CLEANUP_GROUPS } from '@shared/types/cacheCleanup'
import type { CacheCleanupGroupInspection, CacheCleanupSizeSnapshot } from '@shared/types/cacheCleanupIpc'

import { hasLegacyV1Marker, inspectLegacyV1BrowserData } from './legacyV1BrowserData'

const logger = loggerService.withContext('ClearCachePopup')

interface ClearCachePopupParams {
  onClear: (groups: CacheCleanupGroup[]) => Promise<CacheCleanupGroup[]>
}

interface CleanupOptionState {
  loading: boolean
  inspection?: CacheCleanupGroupInspection
}

const CLEANUP_OPTIONS = [
  {
    group: 'normal_cache',
    icon: Trash2,
    titleKey: 'settings.data.clear_cache.options.normal_cache.title',
    descriptionKey: 'settings.data.clear_cache.options.normal_cache.description'
  },
  {
    group: 'site_data',
    icon: Globe2,
    titleKey: 'settings.data.clear_cache.options.site_data.title',
    descriptionKey: 'settings.data.clear_cache.options.site_data.description'
  },
  {
    group: 'orphaned_data',
    icon: FolderX,
    titleKey: 'settings.data.clear_cache.options.orphaned_data.title',
    descriptionKey: 'settings.data.clear_cache.options.orphaned_data.description'
  },
  {
    group: 'logs',
    icon: ScrollText,
    titleKey: 'settings.data.clear_cache.options.logs.title',
    descriptionKey: 'settings.data.clear_cache.options.logs.description'
  },
  {
    group: 'legacy_v1',
    icon: DatabaseZap,
    titleKey: 'settings.data.clear_cache.options.legacy_v1.title',
    descriptionKey: 'settings.data.clear_cache.options.legacy_v1.description'
  }
] as const

type Props = ClearCachePopupParams & PopupInjectedProps<void>

function mergeLegacySizes(
  mainInspection: CacheCleanupGroupInspection,
  browserSize: CacheCleanupSizeSnapshot
): CacheCleanupGroupInspection {
  const knownBytes = [mainInspection.size.bytes, browserSize.bytes].filter((bytes): bytes is number => bytes !== null)
  const bytes = knownBytes.length === 0 ? null : knownBytes.reduce((total, value) => total + value, 0)
  const completeness =
    mainInspection.size.completeness === 'partial' || browserSize.completeness === 'partial' ? 'partial' : 'complete'

  return {
    ...mainInspection,
    size: {
      bytes,
      accuracy: bytes === null ? 'unavailable' : 'estimated',
      completeness
    }
  }
}

function createLoadingOptionStates(): Record<CacheCleanupGroup, CleanupOptionState> {
  return Object.fromEntries(CACHE_CLEANUP_GROUPS.map((group) => [group, { loading: true }])) as Record<
    CacheCleanupGroup,
    CleanupOptionState
  >
}

function getVisibleCleanupGroups(): CacheCleanupGroup[] {
  return CACHE_CLEANUP_GROUPS.filter((group) => group !== 'legacy_v1' || hasLegacyV1Marker())
}

async function inspectCleanupGroup(
  group: CacheCleanupGroup,
  signal: AbortSignal,
  legacyMarker: boolean
): Promise<CacheCleanupGroupInspection> {
  try {
    signal.throwIfAborted()
    const response = await ipcApi.request('app.cache_cleanup.inspect', { groups: [group] })
    signal.throwIfAborted()
    let inspection = response.results[0]
    if (!inspection) throw new Error(`Missing cache cleanup inspection for ${group}`)

    if (group === 'legacy_v1' && (legacyMarker || (inspection.size.bytes ?? 0) > 0)) {
      inspection = mergeLegacySizes(inspection, await inspectLegacyV1BrowserData(signal))
    }
    return inspection
  } catch (error) {
    if (signal.aborted) throw error
    logger.warn('Failed to inspect cache cleanup group', { group, error })
    return {
      group,
      size: {
        bytes: null,
        accuracy: 'unavailable',
        completeness: 'partial'
      }
    }
  }
}

export const ClearCachePopupContainer: React.FC<Props> = ({ open, resolve, onClear }) => {
  const { t } = useTranslation()
  const [selected, setSelected] = useState<Set<CacheCleanupGroup>>(() => new Set())
  const [optionStates, setOptionStates] =
    useState<Record<CacheCleanupGroup, CleanupOptionState>>(createLoadingOptionStates)
  const [visibleGroups, setVisibleGroups] = useState<CacheCleanupGroup[]>(getVisibleCleanupGroups)
  const [cleaning, setCleaning] = useState(false)
  const [hasRunCleanup, setHasRunCleanup] = useState(false)
  const inspectionGeneration = useRef(0)
  const inspectionAbortController = useRef<AbortController | null>(null)
  const popupOpen = useRef(open)

  const refreshInspections = useCallback(async () => {
    inspectionAbortController.current?.abort()
    const abortController = new AbortController()
    inspectionAbortController.current = abortController
    const generation = ++inspectionGeneration.current
    const legacyMarker = hasLegacyV1Marker()
    setVisibleGroups(getVisibleCleanupGroups())
    setOptionStates(createLoadingOptionStates())

    await Promise.all(
      CACHE_CLEANUP_GROUPS.map(async (group) => {
        try {
          const inspection = await inspectCleanupGroup(group, abortController.signal, legacyMarker)
          if (generation !== inspectionGeneration.current || abortController.signal.aborted) return
          if (group === 'legacy_v1') {
            const showLegacy = legacyMarker || (inspection.size.bytes ?? 0) > 0
            setVisibleGroups(CACHE_CLEANUP_GROUPS.filter((key) => key !== 'legacy_v1' || showLegacy))
            if (!showLegacy) setSelected((current) => new Set([...current].filter((key) => key !== 'legacy_v1')))
          }
          setOptionStates((current) => ({ ...current, [group]: { loading: false, inspection } }))
        } catch (error) {
          if (!abortController.signal.aborted) {
            logger.warn('Cache cleanup inspection stopped unexpectedly', { group, error })
          }
        }
      })
    )
  }, [])

  useEffect(() => {
    popupOpen.current = open
    if (open) {
      void refreshInspections()
    } else {
      inspectionAbortController.current?.abort()
    }
    return () => {
      inspectionAbortController.current?.abort()
    }
  }, [open, refreshInspections])

  const selectedGroups = visibleGroups.filter((group) => selected.has(group))
  const selectedStates = selectedGroups.map((group) => optionStates[group])
  const totalLoading = selectedStates.some((state) => state.loading)
  const totalBytes = selectedStates.reduce((total, state) => total + (state.inspection?.size.bytes ?? 0), 0)
  const totalHasUnknown = selectedStates.some(
    (state) =>
      !state.loading && (state.inspection?.size.bytes === null || state.inspection?.size.completeness === 'partial')
  )
  const totalEstimated = selectedStates.some((state) => state.inspection?.size.accuracy === 'estimated')
  const canConfirm = !cleaning && selectedGroups.length > 0 && !totalLoading

  const toggleGroup = async (group: CacheCleanupGroup, checked: boolean) => {
    if (cleaning) return

    if (group === 'legacy_v1' && checked) {
      const confirmed = await popup.confirm({
        title: t('settings.data.clear_cache.legacy_warning.title'),
        content: (
          <Alert
            type="error"
            showIcon
            className="shadow-none"
            message={t('settings.data.clear_cache.legacy_warning.message')}
            description={t('settings.data.clear_cache.legacy_warning.description')}
          />
        ),
        icon: null,
        okText: t('settings.data.clear_cache.legacy_warning.confirm'),
        cancelText: t('common.cancel'),
        okButtonProps: { danger: true },
        maskClosable: false,
        closable: false
      })
      if (!confirmed || !popupOpen.current) return
    }

    setSelected((current) => {
      const next = new Set(current)
      if (checked) next.add(group)
      else next.delete(group)
      return next
    })
  }

  const renderSize = (state: CleanupOptionState) => {
    if (state.loading) {
      return (
        <>
          <LoaderCircle className="size-3.5 animate-spin" />
          {t('settings.data.clear_cache.calculating')}
        </>
      )
    }

    const size = state.inspection?.size
    if (!size || size.bytes === null) return t('settings.data.clear_cache.unavailable')

    const formatted = formatFileSize(size.bytes)
    if (size.completeness === 'partial') return t('settings.data.clear_cache.total_partial', { size: formatted })
    return size.accuracy === 'estimated' ? t('settings.data.clear_cache.approximately', { size: formatted }) : formatted
  }

  const renderTotal = () => {
    if (totalLoading) return t('settings.data.clear_cache.calculating')

    const formatted = formatFileSize(totalBytes)
    if (totalHasUnknown) {
      return t('settings.data.clear_cache.total_partial', { size: formatted })
    }
    if (totalEstimated) {
      return t('settings.data.clear_cache.approximately', { size: formatted })
    }
    return formatted
  }

  const handleConfirm = async () => {
    if (!canConfirm) return

    setCleaning(true)
    const remaining = await onClear(selectedGroups)
    if (!popupOpen.current) return
    if (remaining.length === 0) {
      handleClose()
      return
    }
    setSelected(new Set(remaining))
    setHasRunCleanup(true)
    setCleaning(false)
    void refreshInspections()
  }

  const handleClose = () => {
    popupOpen.current = false
    inspectionAbortController.current?.abort()
    resolve(undefined)
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && handleClose()}>
      <DialogContent size="lg" className="gap-5">
        <DialogHeader>
          <DialogTitle>{t('settings.data.clear_cache.title')}</DialogTitle>
        </DialogHeader>

        <div className="flex max-h-[60vh] flex-col gap-2 overflow-y-auto pr-1">
          {CLEANUP_OPTIONS.filter(({ group }) => visibleGroups.includes(group)).map(
            ({ group, icon: Icon, titleKey, descriptionKey }) => {
              const state = optionStates[group]

              return (
                <ControlRow
                  key={group}
                  className={cn(
                    'gap-3 rounded-lg border p-3',
                    cleaning ? 'cursor-not-allowed opacity-60' : 'hover:bg-muted/40'
                  )}
                  control={
                    <Checkbox
                      checked={selected.has(group)}
                      disabled={cleaning}
                      onCheckedChange={(checked) => void toggleGroup(group, checked === true)}
                    />
                  }>
                  <ControlSlot>
                    <Icon className="size-4 text-muted-foreground" />
                  </ControlSlot>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-start justify-between gap-3">
                      <span className="font-medium">{t(titleKey)}</span>
                      <ControlSlot>
                        <span className="flex items-center gap-1 text-muted-foreground text-xs">
                          {renderSize(state)}
                        </span>
                      </ControlSlot>
                    </span>
                    <span className="mt-1 block text-muted-foreground text-xs leading-5">{t(descriptionKey)}</span>
                  </span>
                </ControlRow>
              )
            }
          )}
        </div>

        <div className="flex items-center justify-between border-t pt-4 text-sm">
          <span className="font-medium">{t('settings.data.clear_cache.selected_total')}</span>
          <span className="text-muted-foreground">{renderTotal()}</span>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={handleClose}>
            {t(cleaning || hasRunCleanup ? 'common.close' : 'common.cancel')}
          </Button>
          <Button variant="destructive" disabled={!canConfirm} loading={cleaning} onClick={handleConfirm}>
            {t('settings.data.clear_cache.button')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const ClearCachePopup = createPopup<ClearCachePopupParams, void>(ClearCachePopupContainer)

export default ClearCachePopup
