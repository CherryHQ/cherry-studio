import { Dices, ImageUp, Loader2, Pencil, Smile, Sparkles, Trash2, Upload, X } from 'lucide-react'
import { type DragEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  ColorPicker,
  ColorPickerEyeDropper,
  ColorPickerHue,
  ColorPickerSelection,
  EmojiAvatar,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip
} from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import {
  CHERRY_IP_COLOR_LABEL_KEYS,
  CHERRY_IP_COLORS,
  CHERRY_IP_OUTFIT_LABEL_KEYS,
  CherryIpAvatar,
  type CherryIpState,
  pickRandomCherryIpOutfit
} from '@renderer/components/Avatar/CherryIpAvatar'
import { EmojiPicker } from '@renderer/components/EmojiPicker'
import {
  CHERRY_IP_COLOR_IDS,
  CHERRY_IP_OUTFIT_IDS,
  type CherryIpColor,
  type CherryIpOutfitId,
  DEFAULT_CHERRY_IP_COLOR,
  DEFAULT_CHERRY_IP_OUTFIT,
  isCherryIpCustomColor,
  normalizeCherryIpCustomColor,
  parseCherryIpAvatarSpec
} from '@shared/utils/cherryIpAvatar'

const UNSELECTED_COLOR_SWATCH_CLASS =
  'border border-foreground/40 dark:border-foreground/65 focus-visible:border-ring dark:focus-visible:border-ring'

const RANDOM_AVATAR_EMOJIS = [
  '💬',
  '✍️',
  '🧑‍💻',
  '📚',
  '🧠',
  '🔍',
  '🎨',
  '📈',
  '🧪',
  '🌐',
  '🗂️',
  '📝',
  '⚡️',
  '🛠️',
  '🎯',
  '🍒',
  '🦉',
  '🐙',
  '🚀',
  '🧭',
  '📮',
  '🎧',
  '🧾',
  '🦊',
  '🐼',
  '🐳',
  '🌱',
  '🍀',
  '🌈',
  '🔮',
  '🎲'
]

/** Where the custom color picker starts before a custom color is picked. */
const CUSTOM_COLOR_SEED = '#f59e0b'
const CUSTOM_COLOR_COMMIT_DELAY_MS = 400

const ACCEPTED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

/** A random avatar emoji that differs from `current`. */
export function pickRandomAvatarEmoji(current?: string): string {
  const pool = RANDOM_AVATAR_EMOJIS.filter((emoji) => emoji !== current)
  return pool[Math.floor(Math.random() * pool.length)]
}

function pickDroppedImage(files: FileList | null | undefined): File | undefined {
  return Array.from(files ?? []).find((file) => ACCEPTED_IMAGE_TYPES.has(file.type))
}

type PickerTab = 'cherry-ip' | 'emoji' | 'upload'

type AvatarPickerProps = {
  /** The emoji shown when there is no image (callers apply their own fallback). */
  emoji: string
  imageSrc?: string
  /** Optional custom trigger icon rendered when no image is set (e.g. default local runtime icon). */
  fallbackIcon?: ReactNode
  /** Currently selected Cherry IP outfit when the caller tracks preset selection. */
  selectedPreset?: CherryIpOutfitId
  /** Currently selected Cherry IP color when the caller tracks preset selection. */
  selectedColor?: CherryIpColor
  /** Optional Morph animation state for the live Cherry IP avatar trigger preview. */
  previewState?: CherryIpState
  /** Eyes follow the mouse cursor on the trigger avatar (used in agent detail views). */
  eyeTrackMouse?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  /** A picked or randomly rolled emoji. */
  onEmojiChange: (emoji: string) => void
  /** A picked or randomly rolled Cherry IP outfit + optional color. When provided, shows the Cherry IP tab. */
  onPresetSelect?: (outfit: CherryIpOutfitId, keepOpen?: boolean, color?: CherryIpColor) => void
  onUpload: (file: File) => void
  /** Removes the image; offered only while there is one. */
  onReset: () => void
  ariaLabel: string
  disabled?: boolean
  /** Locks the popover while the caller is applying a change. */
  pending?: boolean
  portalContainer: HTMLElement | null
  size?: 'sm' | 'md' | 'lg'
  avatarClassName?: string
  avatarFontSize?: number
}

function HeaderAction({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <Tooltip content={label}>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={label}
        onClick={onClick}
        className="size-8 shrink-0 rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground">
        {children}
      </Button>
    </Tooltip>
  )
}

/**
 * Avatar trigger plus one popover: LobeHub-inspired hover overlay + drag-and-drop upload,
 * with Cherry IP outfit, Emoji and Upload tabs. 🎲 rolls within the open tab.
 */
export function AvatarPicker({
  emoji,
  imageSrc,
  fallbackIcon,
  selectedPreset,
  selectedColor,
  previewState = 'idle',
  eyeTrackMouse = false,
  open,
  onOpenChange,
  onEmojiChange,
  onPresetSelect,
  onUpload,
  onReset,
  ariaLabel,
  disabled,
  pending = false,
  portalContainer,
  size = 'md',
  avatarClassName,
  avatarFontSize
}: AvatarPickerProps) {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLInputElement>(null)
  const dragDepthRef = useRef(0)
  const [dragging, setDragging] = useState(false)
  const [zoneDragging, setZoneDragging] = useState(false)
  const parsedSpec = parseCherryIpAvatarSpec(emoji)
  // The popover opens on the tab the current avatar came from.
  const sourceTab: PickerTab = imageSrc ? 'upload' : onPresetSelect && parsedSpec ? 'cherry-ip' : 'emoji'
  const [activeTab, setActiveTab] = useState<PickerTab>(sourceTab)

  const resolvedPreset = selectedPreset ?? parsedSpec?.outfit
  const committedColor: CherryIpColor = selectedColor ?? parsedSpec?.color ?? DEFAULT_CHERRY_IP_COLOR
  // Previews a custom color while the system picker is dragged, before it is saved.
  const [draftColor, setDraftColor] = useState<CherryIpColor>()
  const resolvedColor = draftColor ?? committedColor
  const customColor = isCherryIpCustomColor(resolvedColor) ? resolvedColor : undefined
  const [customColorOpen, setCustomColorOpen] = useState(false)
  const commitTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => setDraftColor(undefined), [committedColor])
  useEffect(() => () => clearTimeout(commitTimerRef.current), [])
  // 'md' matches the h-8 Input the avatar sits beside in the edit dialogs.
  const avatarSize = size === 'lg' ? 84 : size === 'sm' ? 36 : 32
  const fontSize = avatarFontSize ?? (size === 'lg' ? 42 : size === 'sm' ? 18 : 16)
  const radius = size === 'lg' ? 'rounded-[28%]' : 'rounded-lg'
  const uploadLabel = t('library.config.dialogs.create.avatar_upload')

  const acceptsDrag = (event: DragEvent) =>
    !disabled && !pending && Array.from(event.dataTransfer?.types ?? []).includes('Files')

  const handleDragEnter = (event: DragEvent) => {
    if (!acceptsDrag(event)) return
    event.preventDefault()
    dragDepthRef.current += 1
    setDragging(true)
  }

  const handleDragOver = (event: DragEvent) => {
    if (!acceptsDrag(event)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }

  const handleDragLeave = (event: DragEvent) => {
    if (!acceptsDrag(event)) return
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setDragging(false)
  }

  const handleDrop = (event: DragEvent) => {
    if (!acceptsDrag(event)) return
    event.preventDefault()
    dragDepthRef.current = 0
    setDragging(false)
    const file = pickDroppedImage(event.dataTransfer.files)
    if (file) onUpload(file)
  }

  const handleZoneDrop = (event: DragEvent) => {
    event.preventDefault()
    setZoneDragging(false)
    const file = pickDroppedImage(event.dataTransfer.files)
    if (file) onUpload(file)
  }

  const handleOpenChange = (next: boolean) => {
    if (next) setActiveTab(sourceTab)
    else {
      setDraftColor(undefined)
      setCustomColorOpen(false)
    }
    onOpenChange(next)
  }

  // The picker reports every drag step; save once it settles, not on each step.
  const handleCustomColorChange = ([r, g, b]: [number, number, number, number]) => {
    const color = normalizeCherryIpCustomColor(
      `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, '0')).join('')}`
    )
    if (!color || !onPresetSelect || color === resolvedColor) return
    setDraftColor(color)
    clearTimeout(commitTimerRef.current)
    commitTimerRef.current = setTimeout(
      () => onPresetSelect(resolvedPreset ?? DEFAULT_CHERRY_IP_OUTFIT, true, color),
      CUSTOM_COLOR_COMMIT_DELAY_MS
    )
  }

  const handleRandomClick = () => {
    if (onPresetSelect && activeTab === 'cherry-ip') {
      onPresetSelect(pickRandomCherryIpOutfit(resolvedPreset), true, resolvedColor)
    } else {
      onEmojiChange(pickRandomAvatarEmoji(emoji))
    }
  }

  const pickEmoji = (next: string) => {
    onEmojiChange(next)
    onOpenChange(false)
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <div
        className="group/avatar relative inline-flex shrink-0"
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            aria-label={ariaLabel}
            disabled={disabled || pending}
            className={cn(
              'group relative min-h-0 overflow-hidden rounded-lg p-0 text-foreground shadow-none transition-[color,background-color,box-shadow] hover:bg-transparent hover:text-foreground focus-visible:bg-transparent',
              size === 'lg' ? 'size-21 rounded-[28%]' : size === 'sm' ? 'size-9' : 'size-8',
              dragging && 'ring-2 ring-primary ring-offset-2 ring-offset-background'
            )}>
            <AssistantAvatarImage
              src={imageSrc}
              alt={ariaLabel}
              size={avatarSize}
              className={cn(radius, 'object-cover', avatarClassName)}
              fallback={
                fallbackIcon ??
                (resolvedPreset ? (
                  <CherryIpAvatar
                    outfit={resolvedPreset}
                    color={resolvedColor}
                    state={previewState}
                    size={avatarSize}
                    shape="square"
                    animated
                    eyeTrackMouse={eyeTrackMouse}
                    className={cn(radius, avatarClassName)}
                  />
                ) : (
                  // Match the adjacent Input's rounded-lg + hairline border.
                  <EmojiAvatar
                    size={avatarSize}
                    fontSize={fontSize}
                    className={cn(radius, 'border border-border', avatarClassName)}>
                    {emoji}
                  </EmojiAvatar>
                ))
              }
            />
            <span
              className={cn(
                'pointer-events-none absolute inset-0 flex items-center justify-center bg-background/70 text-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100',
                radius,
                (pending || dragging) && 'opacity-100'
              )}>
              {pending ? (
                <Loader2 className={cn('animate-spin', size === 'lg' ? 'size-5' : 'size-3.5')} aria-hidden />
              ) : dragging ? (
                <Upload className={cn('text-primary', size === 'lg' ? 'size-5' : 'size-3.5')} aria-hidden />
              ) : (
                <Pencil className={cn(size === 'lg' ? 'size-5' : 'size-3.5')} aria-hidden />
              )}
            </span>
          </Button>
        </PopoverTrigger>

        {/* LobeHub-style hover reset badge on large avatars when a custom image is set */}
        {size === 'lg' && imageSrc && !pending && !disabled ? (
          <Tooltip content={t('library.config.dialogs.create.avatar_remove_image')}>
            <button
              type="button"
              aria-label={t('library.config.dialogs.create.avatar_remove_image')}
              onClick={(event) => {
                event.stopPropagation()
                onReset()
              }}
              className="absolute -top-1 -right-1 z-10 flex size-5 items-center justify-center rounded-full border-2 border-background bg-muted text-muted-foreground opacity-0 shadow-xs transition-opacity group-hover/avatar:opacity-100 hover:bg-destructive hover:text-destructive-foreground focus-visible:opacity-100">
              <X className="size-3" aria-hidden />
            </button>
          </Tooltip>
        ) : null}
      </div>

      {/* Outside the popover so a file chosen after it closes still reaches onUpload. */}
      <input
        ref={inputRef}
        type="file"
        className="hidden"
        disabled={pending}
        aria-label={uploadLabel}
        accept="image/png, image/jpeg, image/gif, image/webp"
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) onUpload(file)
        }}
      />
      <PopoverContent
        portalContainer={portalContainer}
        className="max-h-(--radix-popover-content-available-height) w-80 max-w-[calc(100vw-2rem)] overflow-x-hidden overflow-y-auto p-0"
        // Using the file input is not leaving the picker, so the menu stays for a retry.
        onInteractOutside={(event) => event.target === inputRef.current && event.preventDefault()}>
        <fieldset disabled={pending} aria-busy={pending} className="m-0 min-w-0 border-0 p-0">
          <div className="flex items-center justify-between gap-2 px-3 pt-3">
            <span className="text-sm font-medium text-foreground">{ariaLabel}</span>
            {/* Keeps the header height when the upload tab hides 🎲. */}
            <div className="flex h-8 items-center">
              {activeTab !== 'upload' ? (
                <HeaderAction label={t('library.config.dialogs.create.avatar_random')} onClick={handleRandomClick}>
                  <Dices className="size-4" />
                </HeaderAction>
              ) : null}
            </div>
          </div>

          <Tabs
            value={activeTab}
            onValueChange={(value) => setActiveTab(value as PickerTab)}
            className="mt-2 flex flex-col">
            <div className="px-3">
              <TabsList className={cn('grid h-8 w-full', onPresetSelect ? 'grid-cols-3' : 'grid-cols-2')}>
                {onPresetSelect ? (
                  <TabsTrigger value="cherry-ip" className="gap-1.5 text-xs">
                    <Sparkles className="size-3.5" aria-hidden />
                    {t('library.config.dialogs.create.avatar_cherry_ip')}
                  </TabsTrigger>
                ) : null}
                <TabsTrigger value="emoji" className="gap-1.5 text-xs">
                  <Smile className="size-3.5" aria-hidden />
                  {t('library.config.dialogs.create.avatar_emoji_tab')}
                </TabsTrigger>
                <TabsTrigger value="upload" className="gap-1.5 text-xs">
                  <ImageUp className="size-3.5" aria-hidden />
                  {t('library.config.dialogs.create.avatar_upload_tab')}
                </TabsTrigger>
              </TabsList>
            </div>

            {onPresetSelect ? (
              <TabsContent value="cherry-ip" className="m-0 w-full p-3">
                {/* Centered large live preview */}
                <div className="flex items-center justify-center py-3">
                  <CherryIpAvatar
                    outfit={resolvedPreset ?? DEFAULT_CHERRY_IP_OUTFIT}
                    color={resolvedColor}
                    state={previewState}
                    size={88}
                    shape="square"
                    animated
                    eyeTrackMouse
                  />
                </div>

                {/* Clean icon-only shape grid (centered rows) */}
                <div className="flex flex-wrap items-center justify-center gap-1.5 pt-1 pb-3">
                  {CHERRY_IP_OUTFIT_IDS.map((outfitId) => {
                    const label = t(CHERRY_IP_OUTFIT_LABEL_KEYS[outfitId])
                    const selected = !imageSrc && resolvedPreset === outfitId
                    return (
                      <button
                        key={outfitId}
                        type="button"
                        aria-label={label}
                        aria-pressed={selected}
                        onClick={() => onPresetSelect(outfitId, false, resolvedColor)}
                        className={cn(
                          'group relative flex size-[68px] cursor-pointer items-center justify-center rounded-xl transition-colors hover:bg-muted/70',
                          selected ? 'bg-muted' : 'bg-transparent'
                        )}>
                        <CherryIpAvatar
                          outfit={outfitId}
                          color={resolvedColor}
                          size={44}
                          shape="square"
                          animated={selected}
                          className="transition-transform group-hover:scale-105"
                        />
                      </button>
                    )
                  })}
                </div>

                {/* Bottom divider + color swatch row */}
                <div
                  className="flex items-center justify-between gap-1 border-t border-border/70 pt-3 pb-0.5"
                  role="group"
                  aria-label={t('library.config.dialogs.create.avatar_color_group')}>
                  {CHERRY_IP_COLOR_IDS.map((colorId) => {
                    const colorMeta = CHERRY_IP_COLORS[colorId]
                    const colorLabel = t(CHERRY_IP_COLOR_LABEL_KEYS[colorId])
                    const isColorSelected = resolvedColor === colorId
                    return (
                      <Tooltip key={colorId} content={colorLabel}>
                        <button
                          type="button"
                          aria-label={colorLabel}
                          aria-pressed={isColorSelected}
                          onClick={() => onPresetSelect(resolvedPreset ?? DEFAULT_CHERRY_IP_OUTFIT, true, colorId)}
                          style={{ backgroundColor: colorMeta.swatch }}
                          className={cn(
                            'size-6.5 cursor-pointer rounded-full transition-transform hover:scale-110',
                            isColorSelected
                              ? 'ring-2 ring-foreground/65 ring-offset-2 ring-offset-background'
                              : UNSELECTED_COLOR_SWATCH_CLASS
                          )}
                        />
                      </Tooltip>
                    )
                  })}
                  <Popover open={customColorOpen} onOpenChange={setCustomColorOpen}>
                    <Tooltip content={t('library.config.dialogs.create.avatar_custom_color')}>
                      <PopoverTrigger asChild>
                        <button
                          type="button"
                          aria-label={t('library.config.dialogs.create.avatar_custom_color')}
                          aria-pressed={Boolean(customColor)}
                          style={{
                            background:
                              customColor ??
                              'conic-gradient(#f43f5e, #f59e0b, #10b981, #06b6d4, #3b6ef6, #8b5cf6, #ec4899, #f43f5e)'
                          }}
                          className={cn(
                            'size-6.5 cursor-pointer rounded-full transition-transform hover:scale-110',
                            customColor
                              ? 'ring-2 ring-foreground/65 ring-offset-2 ring-offset-background'
                              : UNSELECTED_COLOR_SWATCH_CLASS
                          )}
                        />
                      </PopoverTrigger>
                    </Tooltip>
                    <PopoverContent portalContainer={portalContainer} side="top" align="end" className="w-64 p-3">
                      <ColorPicker
                        value={customColor ?? CUSTOM_COLOR_SEED}
                        onChange={handleCustomColorChange}
                        className="gap-3">
                        <ColorPickerSelection
                          aria-label={t('settings.theme.color_picker.selection')}
                          className="h-40 w-full rounded-lg"
                        />
                        <div className="flex items-center gap-2">
                          <ColorPickerEyeDropper
                            aria-label={t('settings.theme.color_picker.eyedropper')}
                            size="icon-sm"
                          />
                          <ColorPickerHue aria-label={t('settings.theme.color_picker.hue')} className="flex-1" />
                        </div>
                      </ColorPicker>
                    </PopoverContent>
                  </Popover>
                </div>
              </TabsContent>
            ) : null}

            <TabsContent value="emoji" className="m-0 w-full min-w-0">
              <EmojiPicker onEmojiClick={pickEmoji} />
            </TabsContent>

            <TabsContent value="upload" className="m-0 w-full p-3">
              {imageSrc ? (
                <div className="flex flex-col items-center gap-3 py-2">
                  <AssistantAvatarImage
                    src={imageSrc}
                    alt=""
                    size={88}
                    className="rounded-[28%] object-cover"
                    fallback={null}
                  />
                  <div className="flex items-center gap-2">
                    <Button type="button" variant="outline" size="sm" onClick={() => inputRef.current?.click()}>
                      <ImageUp className="size-3.5" aria-hidden />
                      {t('library.config.dialogs.create.avatar_replace_image')}
                    </Button>
                    <Button type="button" variant="ghost" size="sm" onClick={onReset}>
                      <Trash2 className="size-3.5" aria-hidden />
                      {t('library.config.dialogs.create.avatar_remove_image')}
                    </Button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => inputRef.current?.click()}
                  onDragOver={(event) => {
                    event.preventDefault()
                    setZoneDragging(true)
                  }}
                  onDragLeave={() => setZoneDragging(false)}
                  onDrop={handleZoneDrop}
                  className={cn(
                    'flex h-44 w-full cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border-strong text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground',
                    zoneDragging && 'border-primary bg-primary/5 text-foreground'
                  )}>
                  <ImageUp className="size-6" aria-hidden />
                  <span className="text-sm font-medium text-foreground">{uploadLabel}</span>
                  <span className="text-xs">{t('library.config.dialogs.create.avatar_upload_hint')}</span>
                </button>
              )}
            </TabsContent>
          </Tabs>
        </fieldset>
      </PopoverContent>
    </Popover>
  )
}
