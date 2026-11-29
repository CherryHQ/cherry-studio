import { Monitor, Moon, Sun } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import {
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger
} from '@cherrystudio/ui'
import { useTheme } from '@renderer/hooks/useTheme'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'

/**
 * Theme picker, rendered as a submenu of the account menu (Refs #25724). Must
 * be used inside a DropdownMenu.
 */
export function AppearanceMenu({ onRequestClose }: { onRequestClose?: () => void }) {
  const { t } = useTranslation()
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
    <DropdownMenuSub>
      <DropdownMenuSubTrigger aria-label={t('settings.appearance.title')} className="gap-2">
        <CurrentThemeIcon className="!text-muted-foreground size-4" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-left">{t('settings.appearance.title')}</span>
        <span className="ml-auto text-muted-foreground">{labels[settedTheme]}</span>
      </DropdownMenuSubTrigger>
      <DropdownMenuPortal>
        <DropdownMenuSubContent aria-label={t('settings.appearance.title')} className="w-52">
          <DropdownMenuRadioGroup
            value={settedTheme}
            onValueChange={(value) => {
              setTheme(value as ThemeMode)
              onRequestClose?.()
            }}>
            {options.map((value) => {
              const Icon = icons[value]
              return (
                <DropdownMenuRadioItem key={value} value={value} className="gap-2">
                  <Icon size={16} className="text-muted-foreground" aria-hidden />
                  <span>{labels[value]}</span>
                </DropdownMenuRadioItem>
              )
            })}
          </DropdownMenuRadioGroup>
        </DropdownMenuSubContent>
      </DropdownMenuPortal>
    </DropdownMenuSub>
  )
}
