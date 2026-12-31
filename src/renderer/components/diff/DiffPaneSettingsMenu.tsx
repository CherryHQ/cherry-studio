import { MoreHorizontal } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Tooltip
} from '@cherrystudio/ui'
import { useMultiplePreferences } from '@data/hooks/usePreference'

export const DIFF_PANE_SETTING_KEYS = {
  diffStyle: 'feature.agent.diff_pane.diff_style',
  wordWrap: 'feature.agent.diff_pane.word_wrap',
  treePosition: 'feature.agent.diff_pane.tree_position',
  hideTests: 'feature.agent.diff_pane.hide_tests',
  hideIgnored: 'feature.agent.diff_pane.hide_ignored',
  hideGenerated: 'feature.agent.diff_pane.hide_generated',
  hideReviewed: 'feature.agent.diff_pane.hide_reviewed',
  autoCollapseReviewed: 'feature.agent.diff_pane.auto_collapse_reviewed'
} as const

export function useDiffPaneSettings() {
  return useMultiplePreferences(DIFF_PANE_SETTING_KEYS)
}

export function DiffPaneSettingsMenuItems({ compactHeader = false }: { compactHeader?: boolean }) {
  const { t } = useTranslation()
  const [settings, setSettings] = useDiffPaneSettings()

  return (
    <>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger inset>{t('agent.preview_pane.settings.tree_position')}</DropdownMenuSubTrigger>
        <DropdownMenuPortal>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup
              value={settings.treePosition}
              onValueChange={(value) => void setSettings({ treePosition: value === 'right' ? 'right' : 'left' })}>
              <DropdownMenuRadioItem value="left">{t('agent.preview_pane.settings.tree_left')}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="right">{t('agent.preview_pane.settings.tree_right')}</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuPortal>
      </DropdownMenuSub>
      {!compactHeader ? (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger inset>{t('agent.diff.settings.view_mode')}</DropdownMenuSubTrigger>
          <DropdownMenuPortal>
            <DropdownMenuSubContent>
              <DropdownMenuRadioGroup
                value={settings.diffStyle}
                onValueChange={(value) => void setSettings({ diffStyle: value === 'split' ? 'split' : 'unified' })}>
                <DropdownMenuRadioItem value="unified">{t('agent.diff.switch_to_unified')}</DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="split">{t('agent.diff.switch_to_split')}</DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuPortal>
        </DropdownMenuSub>
      ) : null}
      <DropdownMenuSeparator />
      <DropdownMenuCheckboxItem
        checked={settings.wordWrap}
        onCheckedChange={(checked) => void setSettings({ wordWrap: checked === true })}
        onSelect={(event) => event.preventDefault()}>
        {t('agent.preview_pane.settings.word_wrap')}
      </DropdownMenuCheckboxItem>
      <DropdownMenuCheckboxItem
        checked={settings.autoCollapseReviewed}
        onCheckedChange={(checked) => void setSettings({ autoCollapseReviewed: checked === true })}
        onSelect={(event) => event.preventDefault()}>
        {t('agent.diff.settings.auto_collapse_reviewed')}
      </DropdownMenuCheckboxItem>
    </>
  )
}

export function DiffPaneSettingsMenu({
  buttonClassName,
  compactHeader = false
}: {
  buttonClassName?: string
  compactHeader?: boolean
}) {
  const { t } = useTranslation()

  return (
    <DropdownMenu>
      <Tooltip content={t('agent.diff.settings.title')} delay={600}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className={buttonClassName}
            data-testid="diff-settings-menu-trigger"
            aria-label={t('agent.diff.settings.title')}>
            <MoreHorizontal size={16} />
          </Button>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-56">
        <DiffPaneSettingsMenuItems compactHeader={compactHeader} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
