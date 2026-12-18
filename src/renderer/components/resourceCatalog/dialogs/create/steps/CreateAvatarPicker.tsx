import { Dices } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { type UseFormReturn, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import {
  CHERRY_IP_COLOR_LABEL_KEYS,
  CHERRY_IP_COLORS,
  CHERRY_IP_OUTFIT_LABEL_KEYS,
  CherryIpAvatar,
  pickRandomCherryIpOutfit
} from '@renderer/components/Avatar/CherryIpAvatar'
import {
  AvatarPicker,
  UNSELECTED_COLOR_SWATCH_CLASS
} from '@renderer/components/resourceCatalog/dialogs/components/AvatarPicker'
import { prepareAvatarImage } from '@renderer/components/resourceCatalog/dialogs/components/prepareAvatarImage'
import { toast } from '@renderer/services/toast'
import { getErrorMessage } from '@renderer/utils/error'
import { blobToDataUrl } from '@renderer/utils/image'
import {
  CHERRY_IP_COLOR_IDS,
  CHERRY_IP_OUTFIT_IDS,
  type CherryIpColorId,
  type CherryIpOutfitId,
  DEFAULT_CHERRY_IP_COLOR,
  DEFAULT_CHERRY_IP_OUTFIT,
  parseCherryIpAvatarSpec,
  tagCherryIpAvatar
} from '@shared/utils/cherryIpAvatar'

import type { ResourceCreateWizardFormValues } from '../types'

type CreateAvatarPickerProps = {
  form: UseFormReturn<ResourceCreateWizardFormValues>
  fallbackAvatar: string
  portalContainer: HTMLElement | null
  disabled?: boolean
  /** Reports while a chosen image is being prepared, so create waits for it. */
  onPendingChange?: (pending: boolean) => void
  size?: 'sm' | 'md' | 'lg'
  avatarClassName?: string
  avatarFontSize?: number
  /** Show an inline Cherry IP outfit quick-strip below the avatar (used on the create hero). */
  showQuickPresets?: boolean
}

/** The create flow's avatar picker: every choice stays in the form until the resource is created. */
export function CreateAvatarPicker({
  form,
  fallbackAvatar,
  onPendingChange,
  showQuickPresets = false,
  ...display
}: CreateAvatarPickerProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const [avatar, avatarImage] = useWatch({ control: form.control, name: ['avatar', 'avatarImage'] })
  const mountedRef = useRef(true)
  const parsedSpec = parseCherryIpAvatarSpec(avatar)
  const selectedPreset = parsedSpec?.outfit
  const selectedColor: CherryIpColorId = parsedSpec?.color ?? DEFAULT_CHERRY_IP_COLOR

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    onPendingChange?.(pending)
  }, [onPendingChange, pending])
  // Leaving the step mid-upload must not keep create locked.
  useEffect(() => () => onPendingChange?.(false), [onPendingChange])

  const upload = async (file: File) => {
    setPending(true)
    try {
      const data = await prepareAvatarImage(file, () => mountedRef.current)
      if (!data) return
      const previewUrl = await blobToDataUrl(new Blob([data], { type: 'image/webp' }))
      if (!mountedRef.current) return
      form.setValue('avatarImage', { data, previewUrl }, { shouldDirty: true })
      setOpen(false)
    } catch (error) {
      if (mountedRef.current) toast.error(getErrorMessage(error))
    } finally {
      if (mountedRef.current) setPending(false)
    }
  }

  const selectAvatar = (value: string) => {
    form.setValue('avatar', value, { shouldDirty: true, shouldTouch: true })
    form.setValue('avatarImage', null, { shouldDirty: true })
  }

  const selectPreset = (outfit: CherryIpOutfitId, keepOpen = false, color: CherryIpColorId = selectedColor) => {
    selectAvatar(tagCherryIpAvatar(outfit, color))
    if (!keepOpen) setOpen(false)
  }

  const picker = (
    <AvatarPicker
      {...display}
      emoji={avatar || fallbackAvatar}
      imageSrc={avatarImage?.previewUrl}
      selectedPreset={selectedPreset}
      selectedColor={selectedColor}
      open={open}
      onOpenChange={setOpen}
      onEmojiChange={selectAvatar}
      onPresetSelect={selectPreset}
      onUpload={(file) => void upload(file)}
      onReset={() => {
        form.setValue('avatarImage', null, { shouldDirty: true })
        setOpen(false)
      }}
      ariaLabel={t('library.config.dialogs.create.avatar_aria')}
      pending={pending}
    />
  )

  if (!showQuickPresets) return picker

  return (
    <div className="flex w-full flex-col items-center gap-2">
      {picker}
      <div className="flex w-full flex-col gap-2 rounded-xl border border-border/70 bg-muted/30 px-2.5 py-2">
        <div className="flex w-full items-center justify-center gap-1.5">
          <div className="flex min-w-0 flex-1 items-center justify-center gap-1 py-0.5">
            {CHERRY_IP_OUTFIT_IDS.map((outfitId) => {
              const label = t(CHERRY_IP_OUTFIT_LABEL_KEYS[outfitId])
              const selected = !avatarImage && selectedPreset === outfitId
              return (
                <button
                  key={outfitId}
                  type="button"
                  disabled={display.disabled || pending}
                  aria-label={label}
                  aria-pressed={selected}
                  onClick={() => selectPreset(outfitId, false, selectedColor)}
                  className={cn(
                    'relative flex aspect-square min-w-0 max-w-9.5 flex-1 cursor-pointer items-center justify-center rounded-xl p-1 transition-all hover:bg-muted',
                    selected ? 'bg-muted ring-1 ring-border-strong' : 'opacity-85 hover:opacity-100'
                  )}>
                  <CherryIpAvatar outfit={outfitId} color={selectedColor} shape="square" animated={false} />
                </button>
              )
            })}
          </div>
          <Tooltip content={t('library.config.dialogs.create.avatar_random')}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={display.disabled || pending}
              aria-label={t('library.config.dialogs.create.avatar_random')}
              onClick={() => selectPreset(pickRandomCherryIpOutfit(selectedPreset))}
              className="size-7 shrink-0 rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground">
              <Dices className="size-3.5" aria-hidden />
            </Button>
          </Tooltip>
        </div>
        <div
          className="flex items-center justify-center gap-2.5 border-t border-border/60 pt-2"
          role="group"
          aria-label={t('library.config.dialogs.create.avatar_color_group')}>
          {CHERRY_IP_COLOR_IDS.map((colorId) => {
            const colorMeta = CHERRY_IP_COLORS[colorId]
            const colorLabel = t(CHERRY_IP_COLOR_LABEL_KEYS[colorId])
            const isColorSelected = selectedColor === colorId
            return (
              <Tooltip key={colorId} content={colorLabel}>
                <button
                  type="button"
                  disabled={display.disabled || pending}
                  aria-label={colorLabel}
                  aria-pressed={isColorSelected}
                  onClick={() => selectPreset(selectedPreset ?? DEFAULT_CHERRY_IP_OUTFIT, false, colorId)}
                  style={{ backgroundColor: colorMeta.swatch }}
                  className={cn(
                    'size-5 cursor-pointer rounded-full transition-transform hover:scale-110',
                    isColorSelected
                      ? 'ring-2 ring-foreground/65 ring-offset-2 ring-offset-background'
                      : UNSELECTED_COLOR_SWATCH_CLASS
                  )}
                />
              </Tooltip>
            )
          })}
        </div>
      </div>
    </div>
  )
}
