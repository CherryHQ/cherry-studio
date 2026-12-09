import { Monitor, Moon, Sun } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger
} from '@cherrystudio/ui'
import { useTheme } from '@renderer/hooks/useTheme'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'

export function AppearanceMenu({ onRequestClose }: { onRequestClose?: () => void }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLDivElement>(null)
  const { settedTheme, setTheme } = useTheme()
  const labels = {
    [ThemeMode.light]: t('settings.theme.light'),
    [ThemeMode.dark]: t('settings.theme.dark'),
    [ThemeMode.system]: t('settings.theme.system')
  }
  const icons = { [ThemeMode.light]: Sun, [ThemeMode.dark]: Moon, [ThemeMode.system]: Monitor }
  const CurrentThemeIcon = icons[settedTheme]
  const options = [ThemeMode.light, ThemeMode.dark, ThemeMode.system]

  return (
    <DropdownMenuSub open={open} onOpenChange={setOpen}>
      <DropdownMenuSubTrigger
        ref={triggerRef}
        aria-label={t('settings.appearance.title')}
        className="h-8 min-h-8 gap-2 py-0">
        <CurrentThemeIcon className="size-4 !text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-left">{t('settings.appearance.title')}</span>
        <span className="shrink-0 text-muted-foreground">{labels[settedTheme]}</span>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent
        aria-label={t('settings.appearance.title')}
        sideOffset={8}
        className="w-48"
        onEscapeKeyDown={(event) => {
          if (!open) return
          event.preventDefault()
          setOpen(false)
          triggerRef.current?.focus()
        }}>
        <DropdownMenuRadioGroup
          value={settedTheme}
          onValueChange={(value) => {
            setTheme(value as ThemeMode)
            onRequestClose?.()
          }}>
          {options.map((value) => {
            const Icon = icons[value]
            return (
              <DropdownMenuRadioItem key={value} value={value}>
                <Icon className="size-3.5 text-muted-foreground" aria-hidden />
                <span>{labels[value]}</span>
              </DropdownMenuRadioItem>
            )
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}
