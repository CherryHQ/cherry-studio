import { Check, Dices } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { type UseFormReturn, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { CHERRY_IP_OUTFITS, CherryIpAvatar, pickRandomCherryIpOutfit } from '@renderer/components/Avatar/CherryIpAvatar'
import { AvatarPicker } from '@renderer/components/resourceCatalog/dialogs/components/AvatarPicker'
import { prepareAvatarImage } from '@renderer/components/resourceCatalog/dialogs/components/prepareAvatarImage'
import { toast } from '@renderer/services/toast'
import { getErrorMessage } from '@renderer/utils/error'
import { blobToDataUrl } from '@renderer/utils/image'
import {
  CHERRY_IP_OUTFIT_IDS,
  type CherryIpOutfitId,
  parseCherryIpAvatar,
  tagCherryIpAvatar
} from '@shared/avatar/cherryIpPresets'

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
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const [avatar, avatarImage] = useWatch({ control: form.control, name: ['avatar', 'avatarImage'] })
  const mountedRef = useRef(true)
  const isZh = i18n?.language?.toLowerCase().startsWith('zh') ?? false
  const selectedPreset = avatarImage ? undefined : parseCherryIpAvatar(avatar)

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

  const selectPreset = (outfit: CherryIpOutfitId, keepOpen = false) => {
    form.setValue('avatar', tagCherryIpAvatar(outfit), { shouldDirty: true })
    form.setValue('avatarImage', null, { shouldDirty: true })
    if (!keepOpen) setOpen(false)
  }

  const picker = (
    <AvatarPicker
      {...display}
      emoji={avatar || fallbackAvatar}
      imageSrc={avatarImage?.previewUrl}
      selectedPreset={selectedPreset}
      open={open}
      onOpenChange={setOpen}
      onEmojiChange={(emoji) => {
        form.setValue('avatar', emoji, { shouldDirty: true })
        form.setValue('avatarImage', null, { shouldDirty: true })
      }}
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
      <div className="flex w-full items-center gap-1.5 rounded-xl border border-border/70 bg-muted/30 px-2 py-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {CHERRY_IP_OUTFIT_IDS.map((outfitId) => {
            const meta = CHERRY_IP_OUTFITS[outfitId]
            const label = isZh ? meta.nameZh : meta.nameEn
            const selected = selectedPreset === outfitId
            return (
              <Tooltip key={outfitId} content={label}>
                <button
                  type="button"
                  disabled={display.disabled || pending}
                  aria-label={label}
                  aria-pressed={selected}
                  onClick={() => selectPreset(outfitId)}
                  className={cn(
                    'relative shrink-0 rounded-[26%] p-0.5 transition-all hover:scale-105',
                    selected
                      ? 'ring-2 ring-primary ring-offset-1 ring-offset-background'
                      : 'opacity-85 hover:opacity-100'
                  )}>
                  <CherryIpAvatar outfit={outfitId} size={30} shape="square" animated={false} />
                  {selected ? (
                    <span className="absolute -right-0.5 -bottom-0.5 flex size-3.5 items-center justify-center rounded-full bg-primary text-primary-foreground">
                      <Check className="size-2" aria-hidden />
                    </span>
                  ) : null}
                </button>
              </Tooltip>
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
    </div>
  )
}
