import {
  ArrowRight,
  Languages,
  Maximize2,
  MessageSquareMore,
  Palette,
  Rocket,
  RotateCcw,
  Settings2
} from 'lucide-react'
import type { FC, ReactNode, Ref } from 'react'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  HelpTooltip,
  PageSidePanel,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip
} from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { DefaultModelSelector } from '@renderer/components/DefaultModelSelector'
import {
  SettingContainer,
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { useDefaultModel } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import { useTheme } from '@renderer/hooks/useTheme'
import { useTimer } from '@renderer/hooks/useTimer'
import { settingsControlClasses } from '@renderer/pages/settings/settingsStyles'
import { toast } from '@renderer/services/toast'
import { scrollIntoView } from '@renderer/utils/dom'
import { cn } from '@renderer/utils/style'
import { TRANSLATE_PROMPT } from '@shared/ai/prompts'
import type { Model } from '@shared/data/types/model'
import { isGenerateImageModel, isNonChatModel } from '@shared/utils/model'

const TopicNamingSettings = lazy(() =>
  import('./TopicNamingSettings').then((module) => ({ default: module.TopicNamingSettings }))
)
const TranslateSettingsPanelContent = lazy(() =>
  import('@renderer/components/translate/TranslateSettings').then((module) => ({
    default: module.TranslateSettingsPanelContent
  }))
)

const logger = loggerService.withContext('ModelSettings')

const DEFAULT_IMAGE_SIZE_SENTINEL = '__default__'
const PAINTING_DEFAULT_IMAGE_SIZE_PRESETS = [
  '1024x1024',
  '1536x1024',
  '1024x1536',
  '1328x1328',
  '1664x928',
  '928x1664',
  '2048x2048',
  '1280x1280',
  '1792x1024',
  '1024x1792'
] as const

interface ModelSettingsProps {
  showSettingsButton?: boolean
  showDescription?: boolean
  showDividers?: boolean
  showPaintingModel?: boolean
  modelFilter?: (model: Model) => boolean
  autoFillEmptyModels?: boolean
  onDefaultModelSelected?: (model: Model) => void | Promise<void>
  compact?: boolean
  focus?: 'default' | 'translate'
  className?: string
}

interface ModelSettingRowProps {
  icon: ReactNode
  title: ReactNode
  description?: ReactNode
  actions?: ReactNode
  compact?: boolean
  inlineWhenCompact?: boolean
  children: ReactNode
  rowRef?: Ref<HTMLDivElement>
  showFocusGuide?: boolean
  /** Search anchor id; only passed by the settings-page (non-compact) mount */
  id?: string
}

const ModelSettingRow: FC<ModelSettingRowProps> = ({
  icon,
  title,
  description,
  actions,
  compact,
  inlineWhenCompact,
  children,
  rowRef,
  showFocusGuide,
  id
}) => (
  <div ref={rowRef} id={id} className={id ? 'scroll-mt-6' : undefined}>
    <SettingRow
      className={cn(
        compact
          ? inlineWhenCompact
            ? 'items-center gap-3 py-1'
            : 'flex-col items-stretch gap-3 py-1'
          : 'items-center gap-6 py-1.5'
      )}>
      <div className="min-w-0 flex-1">
        <SettingRowTitle className="gap-2">
          {icon}
          {title}
          {description && <HelpTooltip content={description} />}
        </SettingRowTitle>
      </div>
      <div
        className={cn(
          'relative flex items-center justify-end gap-2',
          compact ? (inlineWhenCompact ? 'shrink-0' : 'w-full') : 'max-w-full shrink-0'
        )}>
        {showFocusGuide && (
          <span
            aria-hidden="true"
            data-testid="model-settings-focus-guide"
            className="animation-provider-model-pull-guide pointer-events-none absolute top-1/2 right-full z-10 mr-1 flex h-4 w-5 items-center justify-end text-muted-foreground motion-reduce:-translate-y-1/2 motion-reduce:!animate-none">
            <ArrowRight className="size-4" strokeWidth={2.5} />
          </span>
        )}
        {actions}
        <div
          className={cn(
            'flex min-w-0 items-center',
            compact ? (inlineWhenCompact ? 'shrink-0' : 'flex-1') : settingsControlClasses.model
          )}>
          {children}
        </div>
      </div>
    </SettingRow>
  </div>
)

type ModelSettingsPanel = 'quick-model' | 'translate' | null

const MODEL_SETTINGS_DRAWER_WIDTH_CLASS = '!w-[min(31.25rem,calc(100%-1rem))]'
const TRANSLATE_DRAWER_WIDTH_CLASS = '!w-[min(31.25rem,calc(100%-1rem))]'
const SETTINGS_DRAWER_BODY_CLASS = 'space-y-0 px-6 py-5'

const drawerTitleClassName = 'truncate font-semibold text-foreground text-sm leading-4'

const ModelSettings: FC<ModelSettingsProps> = ({
  showSettingsButton = true,
  showDescription = true,
  showDividers = true,
  showPaintingModel = true,
  modelFilter,
  autoFillEmptyModels = false,
  onDefaultModelSelected,
  compact = false,
  focus,
  className
}) => {
  const {
    defaultModel,
    quickModel,
    translateModel,
    paintingModel,
    setDefaultModel,
    setQuickModel,
    setTranslateModel,
    setPaintingModel
  } = useDefaultModel()
  const { providers } = useProviders({ enabled: true })
  const [activePanel, setActivePanel] = useState<ModelSettingsPanel>(null)
  const { theme } = useTheme()
  const { t } = useTranslation()
  const defaultRowRef = useRef<HTMLDivElement | null>(null)
  const translateRowRef = useRef<HTMLDivElement | null>(null)
  const [showFocusGuide, setShowFocusGuide] = useState(false)
  const { setTimeoutTimer } = useTimer()

  const [defaultPaintingImageSize, setDefaultPaintingImageSize] = usePreference('feature.paintings.default_image_size')
  const [translateModelPrompt, setTranslateModelPrompt] = usePreference('feature.translate.model_prompt')

  const chatModelFilter = useCallback(
    (model: Model) => !isNonChatModel(model) && (modelFilter?.(model) ?? true),
    [modelFilter]
  )
  const translateModelFilter = useCallback(
    (model: Model) => !isNonChatModel(model) && (modelFilter?.(model) ?? true),
    [modelFilter]
  )
  const paintingModelFilter = useCallback((model: Model) => isGenerateImageModel(model), [])
  const selectableDefaultModel = defaultModel && chatModelFilter(defaultModel) ? defaultModel : undefined
  const selectableQuickModel = quickModel && chatModelFilter(quickModel) ? quickModel : undefined
  const selectableTranslateModel = translateModel && translateModelFilter(translateModel) ? translateModel : undefined
  const shouldAutoFillEmptyModels =
    autoFillEmptyModels && !selectableDefaultModel && !selectableQuickModel && !selectableTranslateModel

  const onSelectDefault = useCallback(
    (selected: Model | undefined) => {
      if (!selected) return

      const updatePromise = shouldAutoFillEmptyModels
        ? setDefaultModel(selected, { forceCascade: true })
        : setDefaultModel(selected)
      void updatePromise
        .then(() => onDefaultModelSelected?.(selected))
        .catch((error) => {
          logger.error('Failed to handle default model selection', { modelId: selected.id, error })
          toast.error(t('settings.models.manage.operation_failed'))
        })
    },
    [onDefaultModelSelected, setDefaultModel, shouldAutoFillEmptyModels, t]
  )

  const onSelectQuick = useCallback(
    (selected: Model | undefined) => {
      if (!selected) return
      void setQuickModel(selected)
    },
    [setQuickModel]
  )

  const onSelectTranslate = useCallback(
    (selected: Model | undefined) => {
      if (!selected) return
      void setTranslateModel(selected)
    },
    [setTranslateModel]
  )

  const onSelectPainting = useCallback(
    (selected: Model | undefined) => {
      if (!selected) return
      void setPaintingModel(selected)
    },
    [setPaintingModel]
  )

  const onResetTranslatePrompt = () => {
    void setTranslateModelPrompt(TRANSLATE_PROMPT)
  }

  const closePanel = useCallback(() => {
    setActivePanel(null)
  }, [])

  useEffect(() => {
    if (compact || !focus) return

    const target = focus === 'default' ? defaultRowRef.current : translateRowRef.current
    if (!target) return

    const behavior = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
    scrollIntoView(target, { behavior, block: 'center', inline: 'nearest' })
    setShowFocusGuide(true)
    setTimeoutTimer('model-settings-focus-guide', () => setShowFocusGuide(false), 1200)
  }, [compact, focus, setTimeoutTimer])

  const groupStyle = compact ? { padding: 0, border: 'none', background: 'transparent' } : undefined

  const ContainerComponent = compact ? SettingContainer : SettingsContentColumn
  const containerProps = compact ? { style: { padding: 0, background: 'transparent' } } : {}

  return (
    <div className={cn('relative flex min-h-0 flex-1', className)}>
      <ContainerComponent theme={theme} {...containerProps}>
        {!compact && <SettingsPageHeader title={t('settings.model')} description={t('settings.models.description')} />}
        <SettingGroup theme={theme} style={groupStyle} className={compact ? 'space-y-3' : undefined}>
          <ModelSettingRow
            compact={compact}
            id={compact ? undefined : 'setting-model-default-assistant-model'}
            rowRef={defaultRowRef}
            showFocusGuide={focus === 'default' && showFocusGuide}
            icon={<MessageSquareMore size={16} className="lucide-custom shrink-0 text-foreground" />}
            title={t('settings.models.default_assistant_model')}
            description={showDescription ? t('settings.models.default_assistant_model_description') : undefined}>
            <DefaultModelSelector
              model={selectableDefaultModel}
              providers={providers}
              filter={chatModelFilter}
              showSubscriptionOffers={!modelFilter}
              compact={compact}
              onSelect={onSelectDefault}
              placeholder={t('settings.models.empty')}
            />
          </ModelSettingRow>
          {showDividers && <SettingDivider />}
          <ModelSettingRow
            compact={compact}
            id={compact ? undefined : 'setting-model-quick-model'}
            icon={<Rocket size={16} className="lucide-custom shrink-0 text-foreground" />}
            title={t('settings.models.quick_model.label')}
            description={
              <div className="space-y-2">
                {showDescription && <p>{t('settings.models.quick_model.description')}</p>}
                <p>{t('settings.models.quick_model.tooltip')}</p>
              </div>
            }
            actions={
              showSettingsButton && (
                <Button
                  aria-label={t('settings.models.quick_model.setting_title')}
                  className="shrink-0"
                  onClick={() => setActivePanel('quick-model')}
                  size="icon-sm"
                  variant="outline">
                  <Settings2 size={16} />
                </Button>
              )
            }>
            <DefaultModelSelector
              model={selectableQuickModel}
              providers={providers}
              filter={chatModelFilter}
              showSubscriptionOffers={!modelFilter}
              compact={compact}
              onSelect={onSelectQuick}
              placeholder={t('settings.models.empty')}
            />
          </ModelSettingRow>
          {showDividers && <SettingDivider />}
          <ModelSettingRow
            compact={compact}
            id={compact ? undefined : 'setting-model-translate-model'}
            rowRef={translateRowRef}
            showFocusGuide={focus === 'translate' && showFocusGuide}
            icon={<Languages size={16} className="lucide-custom shrink-0 text-foreground" />}
            title={t('settings.models.translate_model')}
            description={showDescription ? t('settings.models.translate_model_description') : undefined}
            actions={
              showSettingsButton && (
                <>
                  {translateModelPrompt !== TRANSLATE_PROMPT && (
                    <Tooltip content={t('common.reset')}>
                      <Button className="shrink-0" onClick={onResetTranslatePrompt} size="icon-sm" variant="outline">
                        <RotateCcw size={16} />
                      </Button>
                    </Tooltip>
                  )}
                  <Button
                    aria-label={t('settings.translate.title')}
                    className="shrink-0"
                    onClick={() => setActivePanel('translate')}
                    size="icon-sm"
                    variant="outline">
                    <Settings2 size={16} />
                  </Button>
                </>
              )
            }>
            <DefaultModelSelector
              model={selectableTranslateModel}
              providers={providers}
              filter={translateModelFilter}
              showSubscriptionOffers={!modelFilter}
              forUtilityTask
              compact={compact}
              onSelect={onSelectTranslate}
              placeholder={t('settings.models.empty')}
            />
          </ModelSettingRow>
          {showPaintingModel && (
            <>
              <SettingDivider />
              <ModelSettingRow
                compact={compact}
                id={compact ? undefined : 'setting-model-painting-model'}
                icon={<Palette size={16} className="lucide-custom shrink-0 text-foreground" />}
                title={t('settings.models.painting_model')}
                description={showDescription ? t('settings.models.painting_model_description') : undefined}>
                <DefaultModelSelector
                  model={paintingModel}
                  providers={providers}
                  filter={paintingModelFilter}
                  showSubscriptionOffers={false}
                  compact={compact}
                  onSelect={onSelectPainting}
                  placeholder={t('settings.models.empty')}
                />
              </ModelSettingRow>
              <SettingDivider />
              <ModelSettingRow
                compact={compact}
                id={compact ? undefined : 'setting-model-painting-default-image-size'}
                icon={<Maximize2 size={16} className="lucide-custom shrink-0 text-foreground" />}
                title={t('settings.models.painting_default_image_size')}
                description={
                  showDescription ? t('settings.models.painting_default_image_size_description') : undefined
                }>
                <Select
                  value={
                    defaultPaintingImageSize &&
                    (PAINTING_DEFAULT_IMAGE_SIZE_PRESETS as readonly string[]).includes(defaultPaintingImageSize)
                      ? defaultPaintingImageSize
                      : DEFAULT_IMAGE_SIZE_SENTINEL
                  }
                  onValueChange={(value) =>
                    void setDefaultPaintingImageSize(value === DEFAULT_IMAGE_SIZE_SENTINEL ? null : value)
                  }>
                  <SelectTrigger
                    size="sm"
                    className="h-7.5 w-full"
                    aria-label={t('settings.models.painting_default_image_size')}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={DEFAULT_IMAGE_SIZE_SENTINEL}>
                      {t('settings.models.painting_default_image_size_default')}
                    </SelectItem>
                    {PAINTING_DEFAULT_IMAGE_SIZE_PRESETS.map((size) => (
                      <SelectItem key={size} value={size}>
                        {size.replace('x', '×')}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </ModelSettingRow>
            </>
          )}
        </SettingGroup>
      </ContainerComponent>
      {showSettingsButton && (
        <>
          <PageSidePanel
            open={activePanel === 'quick-model'}
            onClose={closePanel}
            closeLabel={t('common.close')}
            header={<h2 className={drawerTitleClassName}>{t('settings.models.quick_model.setting_title')}</h2>}
            contentClassName={MODEL_SETTINGS_DRAWER_WIDTH_CLASS}
            bodyClassName={SETTINGS_DRAWER_BODY_CLASS}>
            <Suspense fallback={null}>
              <TopicNamingSettings />
            </Suspense>
          </PageSidePanel>
          <PageSidePanel
            open={activePanel === 'translate'}
            onClose={closePanel}
            closeLabel={t('common.close')}
            header={<h2 className={drawerTitleClassName}>{t('settings.translate.title')}</h2>}
            contentClassName={TRANSLATE_DRAWER_WIDTH_CLASS}
            bodyClassName={SETTINGS_DRAWER_BODY_CLASS}>
            <Suspense fallback={null}>
              <TranslateSettingsPanelContent />
            </Suspense>
          </PageSidePanel>
        </>
      )}
    </div>
  )
}

export default ModelSettings
