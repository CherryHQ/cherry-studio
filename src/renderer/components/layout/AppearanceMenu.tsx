import { ChevronRight, Monitor, Moon, Sun } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger
} from '@cherrystudio/ui'
import { useAccountSubmenu } from '@renderer/hooks/useAccountSubmenu'
import { useTheme } from '@renderer/hooks/useTheme'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'

export function AppearanceMenu({ onRequestClose }: { onRequestClose?: () => void }) {
  const { t } = useTranslation()
  const { settedTheme, setTheme } = useTheme()
  const { open, onOpenChange, initialFocusRef, triggerProps, contentProps } = useAccountSubmenu()
  const labels = {
    [ThemeMode.light]: t('settings.theme.light'),
    [ThemeMode.dark]: t('settings.theme.dark'),
    [ThemeMode.system]: t('settings.theme.system')
  }
  const icons = { [ThemeMode.light]: Sun, [ThemeMode.dark]: Moon, [ThemeMode.system]: Monitor }
  const CurrentThemeIcon = icons[settedTheme]
  const options = [ThemeMode.light, ThemeMode.dark, ThemeMode.system]

  return (
    <DropdownMenu modal={false} open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={t('settings.appearance.title')}
          {...triggerProps}
          className="h-8 min-h-8 w-full justify-start gap-2 rounded-md bg-transparent px-2 py-0 text-[13px] leading-5 text-foreground">
          <CurrentThemeIcon className="size-4 !text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1 truncate text-left">{t('settings.appearance.title')}</span>
          <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
            <span>{labels[settedTheme]}</span>
            <ChevronRight className="size-4" aria-hidden />
          </span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        aria-label={t('settings.appearance.title')}
        align="end"
        side="right"
        sideOffset={8}
        className="w-48"
        {...contentProps}>
        <DropdownMenuRadioGroup
          value={settedTheme}
          onValueChange={(value) => {
            setTheme(value as ThemeMode)
            onOpenChange(false)
            onRequestClose?.()
          }}>
          {options.map((value) => {
            const Icon = icons[value]
            return (
              <DropdownMenuRadioItem
                key={value}
                value={value}
                ref={value === settedTheme ? initialFocusRef : undefined}>
                <Icon className="size-3.5 text-muted-foreground" aria-hidden />
                <span>{labels[value]}</span>
              </DropdownMenuRadioItem>
            )
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
