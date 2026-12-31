import { ChevronDown, ChevronUp } from 'lucide-react'
import { type FC, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useCache } from '@data/hooks/useCache'
import { QuickPanelProvider } from '@renderer/components/QuickPanel'
import { useIsActiveTab, useTabInputFocus } from '@renderer/hooks/tab'
import { useModels } from '@renderer/hooks/useModel'

import Artboard from './components/Artboard'
import PaintingComposer from './components/PaintingComposer'
import PaintingStrip from './components/PaintingStrip'
import PaintingTemplateShowcase from './components/PaintingTemplateShowcase'
import { usePaintingDraftDefaults } from './hooks/usePaintingDraftDefaults'
import { usePaintingGenerationSubmit } from './hooks/usePaintingGenerationSubmit'
import { usePaintingHistory } from './hooks/usePaintingHistory'
import { usePaintingInitialDraft } from './hooks/usePaintingInitialDraft'
import { usePaintingList } from './hooks/usePaintingList'
import { usePaintingModelCatalog } from './hooks/usePaintingModelCatalog'
import { usePaintingModelSwitch } from './hooks/usePaintingModelSwitch'
import { usePaintingProviderOptions } from './hooks/usePaintingProviderOptions'
import { usePaintingResultSync } from './hooks/usePaintingResultSync'
import { usePaintingTemplateCatalog } from './hooks/usePaintingTemplateCatalog'
import { usePromptDockAutoHide } from './hooks/usePromptDockAutoHide'
import { createDefaultPainting } from './model/paintingPipeline'
import type { PaintingData } from './model/types/paintingData'
import { cacheToPaintingGenerationState } from './model/utils/paintingGenerationParams'
import { readPersistedPaintingParams, writePersistedPaintingParams } from './model/utils/persistedPaintingParams'
import { paintingClasses } from './paintingPrimitives'

const PaintingPage: FC = () => {
  const { t } = useTranslation()
  const isActiveTab = useIsActiveTab()
  const { templates: promptPresets } = usePaintingTemplateCatalog()
  const providerOptions = usePaintingProviderOptions()
  const draftDefaults = usePaintingDraftDefaults(providerOptions)

  const [currentPainting, setCurrentPainting] = useState<PaintingData>(() => {
    const params = readPersistedPaintingParams(draftDefaults.providerId, draftDefaults.modelId)
    return createDefaultPainting({ ...draftDefaults, ...(params && { params }) })
  })
  const userEditedParamsDraftIdRef = useRef<string | null>(null)
  const autoHydratedDraftIdRef = useRef<string | null>(null)
  const hydratedParamsKeyRef = useRef<string | null>(null)
  // After generate, collapse the prompt dock so the artboard keeps the space
  // long prompts used to steal (#20739). Blank drafts stay expanded for typing.
  const [promptDockCollapsed, setPromptDockCollapsed] = useState(false)
  const [focusPrompt, setFocusPrompt] = useState<() => boolean>()
  const handlePromptFocusTargetChange = useCallback((focus: (() => boolean) | undefined) => {
    setFocusPrompt(() => focus)
  }, [])

  const patchPainting = useCallback((updates: Partial<PaintingData>) => {
    setCurrentPainting((current) => ({ ...current, ...updates }))
  }, [])

  const history = usePaintingHistory()

  usePaintingInitialDraft({
    currentPainting,
    draftDefaults,
    setCurrentPainting,
    isParamsAutoHydrated:
      autoHydratedDraftIdRef.current === currentPainting.id && userEditedParamsDraftIdRef.current !== currentPainting.id
  })

  // Backfill a background generation's output files when they only reached
  // refreshed history (its completion couldn't update the no-longer-visible
  // draft), so the Artboard reveal doesn't strand on a permanent skeleton.
  usePaintingResultSync({ currentPainting, historyItems: history.items, setCurrentPainting })

  // Rehydrate the running spinner after a page switch: the cache mirror of
  // generation state survives unmount, so re-mounting picks it back up.
  const [cachedGeneration] = useCache(`painting.generation.${currentPainting.id}`)
  const liveGenerationState = useMemo(() => cacheToPaintingGenerationState(cachedGeneration), [cachedGeneration])

  const modelCatalog = usePaintingModelCatalog({
    providerOptions,
    painting: currentPainting
  })

  // Restored receipts need cached terminal states to stop the artboard waiting.
  // Model-less receipts and drafts still use the first enabled catalog model.
  const composerPainting = useMemo<PaintingData>(() => {
    const painting = cachedGeneration ? { ...currentPainting, ...liveGenerationState } : currentPainting
    if (painting.model) return painting
    const fallback = modelCatalog.currentModelOptions.find((option) => option.isEnabled !== false)?.value
    return fallback ? { ...painting, model: String(fallback) } : painting
  }, [cachedGeneration, currentPainting, liveGenerationState, modelCatalog.currentModelOptions])

  // Restore sticky params for the effective fallback model when no default model id is configured.
  useEffect(() => {
    if (!composerPainting.model) return
    const hydrationKey = `${currentPainting.id}:${composerPainting.providerId}:${composerPainting.model}`
    if (hydratedParamsKeyRef.current === hydrationKey) return
    if (userEditedParamsDraftIdRef.current === currentPainting.id) return
    if (Object.keys(currentPainting.params ?? {}).length > 0) return

    hydratedParamsKeyRef.current = hydrationKey
    const saved = readPersistedPaintingParams(composerPainting.providerId, composerPainting.model)
    if (!saved || Object.keys(saved).length === 0) return
    autoHydratedDraftIdRef.current = currentPainting.id
    setCurrentPainting((current) =>
      current.id === currentPainting.id && Object.keys(current.params ?? {}).length === 0
        ? { ...current, params: saved }
        : current
    )
  }, [composerPainting.model, composerPainting.providerId, currentPainting.id, currentPainting.params])

  const handleConfigChange = useCallback(
    (updates: Partial<PaintingData>) => {
      if (updates.params !== undefined) {
        userEditedParamsDraftIdRef.current = currentPainting.id
        if (autoHydratedDraftIdRef.current === currentPainting.id) {
          autoHydratedDraftIdRef.current = null
        }
        if (composerPainting.model) {
          writePersistedPaintingParams(composerPainting.providerId, composerPainting.model, updates.params)
        }
      }
      patchPainting(updates)
    },
    [composerPainting.model, composerPainting.providerId, currentPainting.id, patchPainting]
  )

  const outputModel = useMemo(() => {
    if (currentPainting.files.length === 0) return undefined
    const receipt = history.items.find((item) => item.id === currentPainting.id) ?? currentPainting
    return receipt.model ? { providerId: receipt.providerId, model: receipt.model } : undefined
  }, [currentPainting, history.items])

  const { models } = useModels()
  const model = useMemo(
    () =>
      composerPainting.model
        ? models.find(
            (entry) => entry.providerId === composerPainting.providerId && entry.apiModelId === composerPainting.model
          )
        : undefined,
    [models, composerPainting.providerId, composerPainting.model]
  )

  const {
    generating,
    submitting,
    preparing,
    submit,
    cancel: cancelGeneration
  } = usePaintingGenerationSubmit({
    painting: composerPainting,
    model,
    onPaintingChange: setCurrentPainting,
    ensureCurrentCatalog: modelCatalog.ensureCurrentCatalog
  })

  const showTemplateShowcase =
    !currentPainting.persistedAt &&
    currentPainting.files.length === 0 &&
    !submitting &&
    !generating &&
    !currentPainting.generationStatus &&
    !liveGenerationState.generationStatus

  const switchModel = usePaintingModelSwitch({
    painting: currentPainting,
    sourceModelId: composerPainting.model,
    onPaintingChange: patchPainting,
    ensureProviderCatalog: modelCatalog.ensureProviderCatalog
  })

  const list = usePaintingList({
    painting: currentPainting,
    setCurrentPainting,
    draftDefaults,
    historyItems: history.items,
    cancelGeneration
  })

  // Preparation may still replace/write the record. Once generation is running,
  // it only persists output files and New can save editable fields independently.
  const busy = list.saving || preparing

  const onCancel = useCallback(() => cancelGeneration(currentPainting.id), [cancelGeneration, currentPainting.id])
  const saveCurrentRef = useRef(list.saveCurrent)
  saveCurrentRef.current = list.saveCurrent
  const hasGeneratedImages = composerPainting.files.length > 0
  const canCollapsePromptDock = hasGeneratedImages && !showTemplateShowcase
  // Dim the expanded dock after idle so it never permanently obscures the
  // generated image (#20647). Collapsed, generating, and blank-draft states
  // stay fully visible. The dock keeps its solid strip background — only its
  // opacity changes, restored on hover/focus.
  const promptDockAutoHide = usePromptDockAutoHide({
    enabled: canCollapsePromptDock && !promptDockCollapsed,
    paused: generating || submitting
  })
  const promptDockIdle = promptDockAutoHide.idle

  useEffect(() => {
    return () => {
      void saveCurrentRef.current()
    }
  }, [])

  // Collapse when a painting gains output files (fresh generate or select with
  // images). Expand again while generating so Cancel stays reachable, and for
  // blank drafts that still need the full composer.
  useEffect(() => {
    if (generating || showTemplateShowcase || !hasGeneratedImages) {
      setPromptDockCollapsed(false)
      return
    }
    setPromptDockCollapsed(true)
  }, [composerPainting.id, generating, hasGeneratedImages, showTemplateShowcase])

  useEffect(() => {
    if (isActiveTab) setPromptDockCollapsed(false)
  }, [isActiveTab])
  useTabInputFocus(focusPrompt)

  return (
    <div data-ui="paintings.view" className={paintingClasses.page}>
      <div className={paintingClasses.content} inert={busy} aria-busy={busy}>
        <div className="flex h-full flex-1 flex-col">
          <div className={paintingClasses.frame}>
            <div className={paintingClasses.surface}>
              <PaintingStrip
                selectedPaintingId={currentPainting.id}
                runningPaintingId={generating ? currentPainting.id : undefined}
                items={history.items}
                hasMore={history.hasMore}
                loadMore={history.loadMore}
                onDeletePainting={list.remove}
                onSelectPainting={list.select}
                onAddPainting={list.add}
                adding={busy}
              />

              <div className={paintingClasses.centerPane} data-composer-stage="">
                <div className={paintingClasses.centerStage}>
                  {!showTemplateShowcase && (
                    <Artboard painting={composerPainting} isLoading={generating} outputModel={outputModel} />
                  )}
                </div>
                {showTemplateShowcase && (
                  <section
                    data-testid="painting-template-stage"
                    className="[container-type:size] absolute inset-0 z-0 mx-auto flex min-h-0 w-full max-w-5xl items-center justify-center overflow-hidden px-3 pt-3 pb-36">
                    <div className="flex h-full max-h-80 min-h-0 w-full flex-col items-center">
                      <h1 className="max-w-xl shrink-0 text-center [font-size:clamp(var(--font-size-heading-sm),4cqw,var(--font-size-heading-md))] [line-height:1.1] font-bold tracking-tight">
                        {t('paintings.showcase.title')}
                      </h1>

                      <div className="mt-[clamp(8px,5cqh,30px)] flex min-h-0 w-full flex-1 flex-col items-center">
                        {promptPresets.length > 0 ? (
                          <PaintingTemplateShowcase
                            paintingId={composerPainting.id}
                            prompt={composerPainting.prompt}
                            templates={promptPresets}
                            onSelect={(prompt) => patchPainting({ prompt })}
                          />
                        ) : (
                          <Artboard painting={composerPainting} isLoading={false} outputModel={outputModel} />
                        )}

                        <p className="mt-[clamp(4px,2cqh,10px)] max-w-lg shrink-0 px-4 pb-1 text-center text-xs leading-5 text-muted-foreground">
                          {t('paintings.showcase.caption')}
                        </p>
                      </div>
                    </div>
                  </section>
                )}
                {canCollapsePromptDock && promptDockCollapsed ? (
                  <div className={paintingClasses.promptDockCollapsed} data-testid="painting-prompt-dock-collapsed">
                    <button
                      type="button"
                      className={paintingClasses.promptDockToggle}
                      aria-expanded={false}
                      aria-label={t('paintings.prompt_dock.expand')}
                      onClick={() => setPromptDockCollapsed(false)}>
                      <ChevronUp className="size-3.5" aria-hidden />
                      {t('paintings.prompt_dock.expand')}
                    </button>
                  </div>
                ) : (
                  <div
                    ref={promptDockAutoHide.dockRef}
                    className={`${paintingClasses.promptDock} ${promptDockIdle ? paintingClasses.promptDockIdle : ''}`}
                    data-composer-dock-surface=""
                    data-testid="painting-prompt-dock"
                    data-dock-idle={promptDockIdle ? 'true' : undefined}
                    onPointerMove={promptDockAutoHide.markActive}
                    onPointerDown={promptDockAutoHide.markActive}
                    onPointerEnter={promptDockAutoHide.markActive}
                    onFocusCapture={promptDockAutoHide.markActive}
                    onBlurCapture={promptDockAutoHide.scheduleIdle}>
                    {canCollapsePromptDock && (
                      <div className="mx-auto mb-1 flex w-full max-w-5xl justify-center">
                        <button
                          type="button"
                          className={paintingClasses.promptDockToggle}
                          aria-expanded={true}
                          aria-label={t('paintings.prompt_dock.minimize')}
                          onClick={() => setPromptDockCollapsed(true)}>
                          <ChevronDown className="size-3.5" aria-hidden />
                          {t('paintings.prompt_dock.minimize')}
                        </button>
                      </div>
                    )}
                    <div className="mx-auto w-full max-w-5xl">
                      <QuickPanelProvider>
                        <PaintingComposer
                          painting={composerPainting}
                          provider={modelCatalog.currentProvider}
                          disabled={busy}
                          onFocusTargetChange={handlePromptFocusTargetChange}
                          generating={generating}
                          submitting={submitting}
                          onPromptChange={(prompt) => patchPainting({ prompt })}
                          onGenerate={submit}
                          onCancel={onCancel}
                          onModelSelect={switchModel}
                          onConfigChange={handleConfigChange}
                          onGenerateRandomSeed={(key) =>
                            patchPainting({
                              params: {
                                ...currentPainting.params,
                                [key]: String(Math.floor(Math.random() * 1_000_000))
                              }
                            })
                          }
                        />
                      </QuickPanelProvider>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export default PaintingPage
