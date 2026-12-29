import { BookOpen, Settings2 } from 'lucide-react'
import { type FC, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverContent, PopoverTrigger, SegmentedControl, Tooltip } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { DIALOG_UNMOUNT_DELAY_MS } from '@cherrystudio/ui/utils'
import ComposerSurface, {
  type ComposerSurfaceActions,
  type ComposerSurfaceProps
} from '@renderer/components/composer/ComposerSurface'
import {
  ComposerToolDerivedStateProvider,
  ComposerToolRuntimeHost,
  ComposerToolRuntimeProvider,
  useComposerTokenReconcile,
  useComposerToolDispatch,
  useComposerToolLauncherActions,
  useComposerToolLauncherVersion,
  useComposerToolState
} from '@renderer/components/composer/ComposerToolRuntime'
import type { ComposerDraftToken } from '@renderer/components/composer/tokens'
import { getComposerToolConfig } from '@renderer/components/composer/tools/registry'
import {
  COMPOSER_ICON_ONLY_LABEL_CLASS,
  COMPOSER_ICON_ONLY_SELECTOR_BUTTON_CLASS,
  COMPOSER_SELECTOR_BUTTON_CLASS,
  ComposerToolbarControls
} from '@renderer/components/composer/variants/shared/ComposerControlScaffolding'
import { ComposerDictationButton } from '@renderer/components/composer/variants/shared/ComposerDictationButton'
import { fileToComposerToken } from '@renderer/components/composer/variants/shared/composerTokens'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import type { QuickPanelInputAdapter } from '@renderer/components/QuickPanel'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useModels } from '@renderer/hooks/useModel'
import {
  isNanoBanana3ModelId,
  isNanoBanana3Upscale8kTier,
  meetsNanoBanana3Upscale8kInputSize
} from '@shared/ai/nanoBanana3Upscale'
import type { FileEntry } from '@shared/data/types/file'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { FILE_TYPE } from '@shared/types/file'
import { imageExts, toSafeFileUrl } from '@shared/utils/file'
import { isEditImageModel } from '@shared/utils/model'

import { type BaseConfigItem, isOptionsConfigItem } from '../form/baseConfigItem'
import { controlValue, finiteParamNumberOr, optionalFiniteNumber } from '../form/fieldValue'
import { imageGenerationToFields } from '../form/imageGenerationToFields'
import { SIZE_PREVIEW_KEYS, sizeOptionLabel } from '../form/paintingSize'
import { resolveOptions, resolveOptionValue } from '../form/resolveOptions'
import { useImageGenerationSupport } from '../hooks/useImageGenerationSupport'
import { type InputCapability, usePaintingComposerInputFiles } from '../hooks/usePaintingComposerInputFiles'
import type { MaterializeInputs } from '../hooks/usePaintingGenerationSubmit'
import type { PaintingData } from '../model/types/paintingData'
import { computeImageNaturalSize } from '../utils/computeImageNaturalSize'
import { computeModeSwitchPatch } from '../utils/computeModelFieldReset'
import { supportsImageRequestTimeout } from '../utils/imageGenerationTimeout'
import { supportsMaskedEditing } from '../utils/paintingMask'
import { tabToImageGenerationMode } from '../utils/paintingProviderMode'
import { PaintingImageAddButton, PaintingImageGallery } from './PaintingImageGallery'
import { PaintingMaskEditorDialog } from './PaintingMaskEditorDialog'
import PaintingModelSelector from './PaintingModelSelector'
import { PaintingPromptPresetsDialog } from './PaintingPromptPresetsDialog'
import PaintingSettings from './PaintingSettings'

const PAINTING_MANAGED_TOKEN_KINDS: readonly ComposerDraftToken['kind'][] = ['file']
// Edit-image models render their inputs via the top reference-image tray, not file
// pills, so the composer manages no tokens then (empty set = no doc token reconcile).
const PAINTING_NO_MANAGED_TOKEN_KINDS: readonly ComposerDraftToken['kind'][] = []
const EMPTY_TOKENS: readonly ComposerDraftToken[] = []
const PAINTING_IMAGE_EXTS = imageExts.map((ext) => (ext.startsWith('.') ? ext : `.${ext}`))
const PAINTING_SCOPE = 'painting' as const

/** The composer's own mode switch: text/reference generation vs direct upscaling. */
type ComposerMode = 'generate' | 'upscale'

/** Field types worth surfacing in the compact button summary. */
const SUMMARY_TYPES = new Set<BaseConfigItem['type']>([
  'select',
  'sizeChips',
  'slider',
  'radio',
  'iconRadio',
  'styleToggle'
])

type SummaryConfigItem = Extract<
  BaseConfigItem,
  { type: 'select' | 'sizeChips' | 'slider' | 'radio' | 'iconRadio' | 'styleToggle' }
>

function isSummaryConfigItem(item: BaseConfigItem): item is SummaryConfigItem {
  return SUMMARY_TYPES.has(item.type)
}

function formatSummaryValue(
  item: SummaryConfigItem,
  value: unknown,
  params: PaintingData['params'],
  translate: (key: string) => string
): string | undefined {
  // Size-bearing fields render as chip-style dimensions, matching the size chips.
  if ((SIZE_PREVIEW_KEYS as readonly string[]).includes(item.key ?? '')) {
    if (value === 'custom') {
      const width = optionalFiniteNumber(params?.customSize_width)
      const height = optionalFiniteNumber(params?.customSize_height)
      return width !== null && height !== null && width > 0 && height > 0 ? `${width}×${height}` : undefined
    }
    // Localize the selected option (e.g. `auto` → `自动`) the same way the chips
    // and the artboard prompt bar do, instead of formatting the raw enum.
    return isOptionsConfigItem(item) ? sizeOptionLabel(item, controlValue(value), params, translate) : undefined
  }
  if (item.type === 'slider') return `${finiteParamNumberOr(item.key, value, item.initialValue)}`
  // Option-based: show the selected option's localized label.
  const formattedValue = controlValue(value)
  const match = resolveOptions(item, params ?? {}, translate).find((opt) => controlValue(opt.value) === formattedValue)
  return match?.label ?? formattedValue
}

/**
 * Compact summary of the current parameter selection, shown on the params button so
 * the popover's choices are visible at a glance. Mirrors the form: each field's
 * effective value is `params[key] ?? item.initialValue` (PaintingFieldRenderer), so
 * registry defaults appear before the user explicitly changes them.
 */
function paramsSummary(
  params: PaintingData['params'],
  items: BaseConfigItem[],
  translate: (key: string) => string
): string {
  const parts: string[] = []
  for (const item of items) {
    if (!isSummaryConfigItem(item)) continue
    if (item.condition && !item.condition(params ?? {})) continue
    const storedValue = params?.[item.key]
    // Preserve the custom-size sentinel even for older registry snapshots that
    // did not yet append it to the option list. Its dimensions are validated in
    // formatSummaryValue; every other option still goes through the typed
    // catalog + declared-option boundary below.
    const value = isOptionsConfigItem(item)
      ? storedValue === 'custom' && (SIZE_PREVIEW_KEYS as readonly string[]).includes(item.key)
        ? storedValue
        : resolveOptionValue(item, storedValue, params ?? {}, translate)
      : (params?.[item.key] ?? item.initialValue)
    if (value === undefined || value === null || value === '') continue
    const formatted = formatSummaryValue(item, value, params, translate)
    if (formatted) parts.push(formatted)
  }
  return parts.join(' · ')
}

export interface PaintingComposerProps {
  painting: PaintingData
  /**
   * The selected provider's runtime row. Drives provider-scoped capabilities
   * (endpoint families) the model id alone cannot answer.
   */
  provider?: Provider
  disabled?: boolean
  onFocusTargetChange?: ComposerSurfaceProps['onFocusTargetChange']
  /** Data-derived: a generation is running for this painting (possibly resumed). */
  generating: boolean
  /** Action-scoped: a send started here is in flight. Owned by usePaintingGenerationSubmit. */
  submitting: boolean
  onPromptChange: (value: string) => void
  /**
   * Hands the request its input resolver. The composer holds the draft attachments
   * but does not orchestrate the request — materialization is the request's first
   * step, run by its owner only once the preconditions pass.
   */
  onGenerate: (materialize: MaterializeInputs) => void | Promise<void>
  onCancel: () => void
  onModelSelect: (selection: { providerId: string; modelId: string }) => void
  onConfigChange: (updates: Partial<PaintingData>) => void
  onGenerateRandomSeed?: (key: string) => void
  /**
   * One-click iterate request from the Artboard. When set, the composer
   * appends the entry as a reference-image chip without disturbing other
   * draft attachments. Bound to its originating painting id; stale signals
   * for other paintings are ignored.
   */
  iterateSignal?: { entry: FileEntry; nonce: number; paintingId: string } | null
  /**
   * Acknowledges a delivered (or clear-invalidated) iterate signal so the
   * parent drops it. Prevents a dock remount from replaying a retained
   * signal after a model-switch clear.
   */
  onIterateSignalConsumed?: (nonce: number) => void
}

/** Bottom-toolbar popover hosting the image-generation parameter list. */
const PaintingParamsButton: FC<{
  painting: PaintingData
  iconOnly: boolean
  upscale8kDisabled: boolean
  onConfigChange: (updates: Partial<PaintingData>) => void
  onGenerateRandomSeed?: (key: string) => void
}> = ({ painting, iconOnly, upscale8kDisabled, onConfigChange, onGenerateRandomSeed }) => {
  const { t } = useTranslation()
  const { files } = useComposerToolState()
  const imageCount = files.filter((file) => file.type === FILE_TYPE.IMAGE).length
  const registrySupport = useImageGenerationSupport(painting.providerId, painting.model)
  const configItems = useMemo(
    () => imageGenerationToFields(registrySupport, { mode: tabToImageGenerationMode(painting.mode, imageCount) }),
    [registrySupport, painting.mode, imageCount]
  )
  const summary = useMemo(() => paramsSummary(painting.params, configItems, t), [painting.params, configItems, t])

  // A model without registry fields can still have the timeout control; hiding the entry
  // point would make that setting unreachable.
  if (configItems.length === 0 && !supportsImageRequestTimeout(painting.providerId)) return null

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={cn(
            COMPOSER_SELECTOR_BUTTON_CLASS,
            'text-muted-foreground',
            iconOnly && COMPOSER_ICON_ONLY_SELECTOR_BUTTON_CLASS
          )}
          aria-label={summary ? `${t('common.settings')}: ${summary}` : t('common.settings')}>
          <Settings2 className="size-4" />
          {summary && !iconOnly && (
            <OverflowTitle title={summary}>
              <span className="max-w-55 truncate">{summary}</span>
            </OverflowTitle>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" className="w-[min(300px,calc(100vw-2rem))] p-3">
        <div className="flex max-h-[60vh] flex-col gap-4 overflow-y-auto pr-1">
          <PaintingSettings
            painting={painting}
            inputImageCount={imageCount}
            upscale8kDisabled={upscale8kDisabled}
            onConfigChange={onConfigChange}
            onGenerateRandomSeed={onGenerateRandomSeed}
          />
        </div>
      </PopoverContent>
    </Popover>
  )
}

interface PaintingComposerInnerProps extends PaintingComposerProps {
  model?: Model
  couldAddImageFile: boolean
}

const PaintingComposerInner: FC<PaintingComposerInnerProps> = ({
  painting,
  provider,
  disabled,
  onFocusTargetChange,
  generating,
  submitting,
  onPromptChange,
  onGenerate,
  onCancel,
  onModelSelect,
  onConfigChange,
  onGenerateRandomSeed,
  iterateSignal,
  onIterateSignalConsumed,
  model,
  couldAddImageFile
}) => {
  const { t } = useTranslation()
  const { files, isExpanded } = useComposerToolState()
  const [presetsOpen, setPresetsOpen] = useState(false)
  const presetInputAdapter = useRef<QuickPanelInputAdapter | undefined>(undefined)
  const surfaceActions = useRef<ComposerSurfaceActions | null>(null)
  const restorePresetFocus = useRef(false)
  useEffect(() => {
    if (presetsOpen || !restorePresetFocus.current) return
    // Radix restores modal focus when the close animation finishes.
    const timer = window.setTimeout(() => {
      frame = window.requestAnimationFrame(() => {
        surfaceActions.current?.focus()
        restorePresetFocus.current = false
      })
    }, DIALOG_UNMOUNT_DELAY_MS)
    let frame = 0
    return () => {
      window.clearTimeout(timer)
      window.cancelAnimationFrame(frame)
    }
  }, [presetsOpen])
  const { setFiles, setIsExpanded } = useComposerToolDispatch()
  const { getLaunchers, dispatchLauncher } = useComposerToolLauncherActions()
  const toolLaunchersVersion = useComposerToolLauncherVersion()
  const text = painting.prompt ?? ''
  const [enableSpellCheck] = usePreference('app.spell_check.enabled')
  const [fontSize] = usePreference('chat.message.font_size')
  const config = getComposerToolConfig(PAINTING_SCOPE)

  // `couldAddImageFile` is modality-based (isEditImageModel → inputModalities includes
  // image): whether the model takes an image at all. Whether an image is *required* —
  // the model can only edit, not generate from text — is the one thing modality can't
  // answer, so it reads the registry's modes (no `generate` mode ⇒ image mandatory).
  const support = useImageGenerationSupport(painting.providerId, painting.model)
  const imageRequired =
    couldAddImageFile && !!support?.modes && !support.modes.generate && Object.keys(support.modes).length > 0
  // Models declaring both modes get a Generate / Upscale switch. Upscaling enlarges the
  // input image directly, so it needs an image but no prompt.
  const canToggleUpscale = !!support?.modes?.generate && !!support.modes.upscale
  const upscaleActive = painting.mode === 'upscale' && !!support?.modes?.upscale
  // Gate on the composer's own `files` — the chips the user sees in the image tray.
  // `painting.inputFiles` is NOT usable here: inputs are materialized at generate time
  // (usePaintingComposerInputFiles), so during the draft it still holds the *previous*
  // run's entries. Reading it would leave a freshly-attached image invisible to the gate
  // (edit-only send stuck disabled forever) and would keep the gate open after the last
  // chip is removed. `canonicalGenerate` re-checks `EDIT_IMAGE_REQUIRED` on the
  // materialized entries, so this gate only has to match what the user can see.
  const draftImages = useMemo(() => files.filter((file) => file.type === FILE_TYPE.IMAGE), [files])
  const draftImageCount = draftImages.length
  const missingRequiredImage = (imageRequired || upscaleActive) && draftImageCount === 0
  const imageSources =
    upscaleActive && isNanoBanana3ModelId(painting.model)
      ? draftImages.flatMap((file) =>
          file.path ? [toSafeFileUrl(file.path, file.ext.replace(/^\./, '').toLowerCase() || null)] : []
        )
      : []
  const imageSourcesKey = imageSources.join('\n')
  const [upscale8kInputTooSmall, setUpscale8kInputTooSmall] = useState(false)
  useEffect(() => {
    setUpscale8kInputTooSmall(false)
    if (!imageSourcesKey) return

    let cancelled = false
    void Promise.all(imageSourcesKey.split('\n').map((source) => computeImageNaturalSize(source))).then((sizes) => {
      if (cancelled) return
      setUpscale8kInputTooSmall(
        sizes.some(
          (size) => size !== null && !meetsNanoBanana3Upscale8kInputSize(size.naturalWidth, size.naturalHeight)
        )
      )
    })
    return () => {
      cancelled = true
    }
  }, [imageSourcesKey])
  const upscale8kBlocked = upscale8kInputTooSmall && isNanoBanana3Upscale8kTier(painting.params?.imageResolution)
  // A generate-only model (e.g. Imagen) cannot consume images: an iterate
  // reference attached while it is selected must block the send with guidance
  // instead of reaching the vendor adapter, which rejects image payloads.
  // The reference is kept so switching to an edit-capable model preserves it.
  const hasUnsupportedImage = !couldAddImageFile && draftImageCount > 0

  const placeholder = upscaleActive
    ? t('paintings.upscale.prompt_placeholder')
    : !couldAddImageFile
      ? t('paintings.prompt_placeholder')
      : imageRequired
        ? t('paintings.prompt_placeholder_upload_required')
        : t('paintings.prompt_placeholder_upload')

  const handleModeChange = useCallback(
    (next: ComposerMode) => {
      if (next === (upscaleActive ? 'upscale' : 'generate')) return
      const targetMode =
        next === 'upscale' ? 'upscale' : (tabToImageGenerationMode('generate', draftImageCount) ?? 'generate')
      const paramsPatch = computeModeSwitchPatch(support, targetMode, painting.params ?? {})
      onConfigChange({
        mode: next,
        ...(Object.keys(paramsPatch).length > 0 && { params: { ...painting.params, ...paramsPatch } }),
        // Upscaling never takes a mask; drop it rather than send it silently later.
        ...(next === 'upscale' && painting.maskDataUrl && { maskDataUrl: undefined })
      })
    },
    [draftImageCount, onConfigChange, painting.maskDataUrl, painting.params, support, upscaleActive]
  )

  // The mask is drawn over the first reference image, so it is only valid for that image.
  const firstImage = draftImages[0]
  const firstImageId = firstImage?.fileTokenSourceId
  const maskBaseUrl = firstImage?.path
    ? toSafeFileUrl(firstImage.path, firstImage.ext.replace(/^\./, '').toLowerCase() || null)
    : undefined
  const maskSupported = supportsMaskedEditing(painting.model, provider, model)
  const maskEditable = !upscaleActive && !!maskBaseUrl && maskSupported
  const hasMask = !!painting.maskDataUrl
  const isSvgOutput =
    typeof painting.params?.outputFormat === 'string' && painting.params.outputFormat.toLowerCase() === 'svg'
  const maskSvgConflict = maskEditable && hasMask && isSvgOutput
  const [maskEditorOpen, setMaskEditorOpen] = useState(false)
  const previousFirstImageIdRef = useRef(firstImageId)
  useEffect(() => {
    const previous = previousFirstImageIdRef.current
    previousFirstImageIdRef.current = firstImageId
    // Removing or replacing the base image orphans its mask. An initial seed
    // (undefined → id) after a remount keeps it: that is the same image.
    if (hasMask && previous !== undefined && previous !== firstImageId) onConfigChange({ maskDataUrl: undefined })
  }, [firstImageId, hasMask, onConfigChange])
  useEffect(() => {
    if (!maskEditable) setMaskEditorOpen(false)
    // A model still loading may override a mask-incompatible provider default.
    if (hasMask && provider && model && !maskSupported) onConfigChange({ maskDataUrl: undefined })
  }, [maskEditable, hasMask, provider, model, maskSupported, onConfigChange])

  // `unknown` while the model is still resolving from the async catalog; `accept`
  // once it resolves to an edit-capable model, `reject` otherwise. Drives the
  // draft-clear on a model switch (see usePaintingComposerInputFiles CLEAR).
  const inputCapability: InputCapability = !model ? 'unknown' : couldAddImageFile ? 'accept' : 'reject'

  const { materializeInputs } = usePaintingComposerInputFiles({
    paintingId: painting.id,
    inputFiles: painting.inputFiles ?? [],
    files,
    setFiles,
    inputCapability,
    providerId: painting.providerId,
    appendSignal: iterateSignal ?? null,
    onAppendSignalConsumed: onIterateSignalConsumed
  })

  // Edit-image models: images live in the top reference-image tray (reads `files` from
  // context), so emit no file pills and manage no tokens — `files` stays authoritative.
  const tokens = useMemo(
    () => (couldAddImageFile ? EMPTY_TOKENS : files.map(fileToComposerToken)),
    [couldAddImageFile, files]
  )
  const handleTokensChange = useComposerTokenReconcile({ scope: PAINTING_SCOPE, model })

  const handleTextChange = useCallback((value: string) => onPromptChange(value), [onPromptChange])

  // The request is orchestrated by its owner (usePaintingGenerationSubmit), which
  // holds the re-entrancy guard and runs materialization only after the preconditions
  // pass. This composer reports intent and hands over the resolver; it deliberately
  // keeps no send state of its own.
  const handleSendDraft = useCallback(() => onGenerate(materializeInputs), [materializeInputs, onGenerate])

  return (
    <ComposerToolDerivedStateProvider couldAddImageFile={couldAddImageFile} extensions={PAINTING_IMAGE_EXTS}>
      <ComposerToolRuntimeHost scope={PAINTING_SCOPE} model={model} />
      <ComposerSurface
        editable={!disabled}
        onFocusTargetChange={onFocusTargetChange}
        onActionsChange={(actions) => {
          surfaceActions.current = actions
        }}
        voiceTarget={{ targetId: `composer:painting:${painting.id}`, sourceEntityId: painting.id }}
        text={text}
        onTextChange={handleTextChange}
        tokens={tokens}
        managedTokenKinds={couldAddImageFile ? PAINTING_NO_MANAGED_TOKEN_KINDS : PAINTING_MANAGED_TOKEN_KINDS}
        onTokensChange={handleTokensChange}
        topContent={
          couldAddImageFile ? (
            <PaintingImageGallery
              maskEditable={maskEditable}
              hasMask={hasMask}
              onEditMask={() => setMaskEditorOpen(true)}
              onClearMask={() => onConfigChange({ maskDataUrl: undefined })}
            />
          ) : undefined
        }
        placeholder={placeholder}
        sendDisabled={
          generating ||
          submitting ||
          !model ||
          (text.trim().length === 0 && files.length === 0) ||
          missingRequiredImage ||
          maskSvgConflict ||
          upscale8kBlocked ||
          hasUnsupportedImage
        }
        sendBlockedReason={
          missingRequiredImage
            ? t(upscaleActive ? 'paintings.upscale.image_required' : 'paintings.edit.image_required')
            : maskSvgConflict
              ? t('paintings.mask.svg_conflict')
              : upscale8kBlocked
                ? t('paintings.upscale.requires_2k_for_8k')
                : hasUnsupportedImage
                  ? t('paintings.iterate_needs_edit_model')
                  : undefined
        }
        isLoading={generating}
        onSendDraft={handleSendDraft}
        onPause={onCancel}
        supportedExts={PAINTING_IMAGE_EXTS}
        setFiles={setFiles}
        filesCount={files.length}
        isExpanded={isExpanded}
        onExpandedChange={setIsExpanded}
        quickPanelEnabled={config.enableQuickPanel ?? false}
        enableDragDrop={config.enableDragDrop ?? true}
        enableSpellCheck={enableSpellCheck}
        fontSize={fontSize}
        narrowMode
        getToolLaunchers={() => getLaunchers()}
        toolLaunchersVersion={toolLaunchersVersion}
        onToolLauncherSelect={(launcher, options) => dispatchLauncher(launcher, options)}
        sendAccessory={(inputAdapter) => <ComposerDictationButton inputAdapter={inputAdapter} />}
        renderLeftControls={(inputAdapter, unifiedPanelControl) => (
          <ComposerToolbarControls
            inputAdapter={inputAdapter}
            unifiedPanelControl={unifiedPanelControl}
            leading={couldAddImageFile ? <PaintingImageAddButton /> : undefined}
            showToolMenu={!couldAddImageFile}
            renderContextControls={({ iconOnly }) => (
              <>
                <PaintingModelSelector
                  hideTitle
                  painting={painting}
                  onSelect={onModelSelect}
                  className={cn(COMPOSER_SELECTOR_BUTTON_CLASS, 'w-auto max-w-[200px] border border-border-subtle')}
                />
                {canToggleUpscale && (
                  <SegmentedControl<ComposerMode>
                    size="sm"
                    aria-label={t('paintings.mode.label')}
                    value={upscaleActive ? 'upscale' : 'generate'}
                    onValueChange={handleModeChange}
                    options={[
                      { value: 'generate', label: t('paintings.mode.generate') },
                      { value: 'upscale', label: t('paintings.mode.upscale') }
                    ]}
                  />
                )}
                <PaintingParamsButton
                  painting={painting}
                  iconOnly={iconOnly}
                  upscale8kDisabled={upscale8kInputTooSmall}
                  onConfigChange={onConfigChange}
                  onGenerateRandomSeed={onGenerateRandomSeed}
                />
                <Tooltip content={t('settings.prompts.title')} isOpen={iconOnly ? undefined : false}>
                  <Button
                    ref={(element) => {
                      if (element) presetInputAdapter.current = inputAdapter
                    }}
                    data-ui="paintings.prompt-presets.action.open"
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={cn(COMPOSER_SELECTOR_BUTTON_CLASS, iconOnly && COMPOSER_ICON_ONLY_SELECTOR_BUTTON_CLASS)}
                    aria-label={t('settings.prompts.title')}
                    aria-haspopup="dialog"
                    aria-expanded={presetsOpen}
                    onClick={() => {
                      restorePresetFocus.current = false
                      setPresetsOpen(true)
                    }}>
                    <BookOpen className="size-4" />
                    <span
                      data-ui="part:prompt-presets-label"
                      className={cn(iconOnly && COMPOSER_ICON_ONLY_LABEL_CLASS)}>
                      {t('settings.prompts.title')}
                    </span>
                  </Button>
                </Tooltip>
              </>
            )}
          />
        )}
      />
      <PaintingPromptPresetsDialog
        open={presetsOpen}
        onOpenChange={setPresetsOpen}
        onApply={(content) => {
          restorePresetFocus.current = true
          const adapter = presetInputAdapter.current
          if (adapter) {
            adapter.insertText(content)
            adapter.focus()
          } else {
            onPromptChange(`${painting.prompt ?? ''}${content}`)
          }
        }}
      />
      {maskEditable && maskBaseUrl && (
        <PaintingMaskEditorDialog
          open={maskEditorOpen}
          onOpenChange={setMaskEditorOpen}
          imageUrl={maskBaseUrl}
          initialMaskDataUrl={painting.maskDataUrl}
          onApply={(maskDataUrl) => onConfigChange({ maskDataUrl })}
        />
      )}
    </ComposerToolDerivedStateProvider>
  )
}

/**
 * The painting prompt bar, rebuilt on the shared `ComposerSurface`. The image-gen
 * model selector + parameter list live in the bottom toolbar; image inputs flow
 * through the composer attachment pipeline, bridged to the page's `FileEntry[]`.
 */
const PaintingComposer: FC<PaintingComposerProps> = (props) => {
  const { painting } = props
  const { models } = useModels()
  const model = useMemo(
    () =>
      painting.model
        ? models.find((entry) => entry.providerId === painting.providerId && entry.apiModelId === painting.model)
        : undefined,
    [models, painting.providerId, painting.model]
  )
  const couldAddImageFile = model ? isEditImageModel(model) : false

  return (
    // Key the provider (which owns `files`) by painting id only: a different painting
    // is a different editing session and must reset + re-seed the draft. A model
    // switch must NOT remount — that would wipe an in-progress draft — so the
    // `switchModel` `inputFiles: []` clear is reconciled reactively instead (see
    // usePaintingComposerInputFiles CLEAR). Keying on the model here used to work only
    // because the removed writeback kept `painting.inputFiles === files`.
    <ComposerToolRuntimeProvider
      key={painting.id}
      initialState={{ files: [], couldAddImageFile, extensions: PAINTING_IMAGE_EXTS }}
      actions={{ addNewTopic: () => {}, onTextChange: () => {} }}>
      <PaintingComposerInner {...props} model={model} couldAddImageFile={couldAddImageFile} />
    </ComposerToolRuntimeProvider>
  )
}

export default PaintingComposer
