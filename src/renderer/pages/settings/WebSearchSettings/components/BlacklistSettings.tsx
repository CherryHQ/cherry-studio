import { Info } from 'lucide-react'
import type { FC } from 'react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, Button, HelpTooltip, Textarea } from '@cherrystudio/ui'
import { SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import { useWebSearchSettings } from '@renderer/hooks/useWebSearch'
import { settingsControlClasses } from '@renderer/pages/settings/settingsStyles'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'

import { useWebSearchPersist } from '../hooks/useWebSearchPersist'
import { parseWebSearchBlacklistInput } from '../utils/webSearchBlacklist'

const BlacklistSettings: FC = () => {
  const { t } = useTranslation()
  const [invalidEntries, setInvalidEntries] = useState<string[]>([])
  const { excludeDomains, setExcludeDomains } = useWebSearchSettings()
  const savedBlacklistInput = excludeDomains.join('\n')
  const [blacklistInput, setBlacklistInput] = useState(savedBlacklistInput)
  const [blacklistBaseline, setBlacklistBaseline] = useState(savedBlacklistInput)
  const blacklistDirty = blacklistInput !== blacklistBaseline
  const persist = useWebSearchPersist()

  useEffect(() => {
    if (!blacklistDirty) {
      setBlacklistInput(savedBlacklistInput)
    }
    setBlacklistBaseline(savedBlacklistInput)
  }, [blacklistDirty, savedBlacklistInput])

  async function updateManualBlacklist(blacklist: string) {
    const { validDomains, invalidEntries: parsedInvalidEntries } = parseWebSearchBlacklistInput(blacklist)

    setInvalidEntries(parsedInvalidEntries)
    if (parsedInvalidEntries.length > 0) return

    const saved = await persist(() => setExcludeDomains(validDomains), 'Failed to save web search blacklist')
    if (saved.ok) {
      const nextBlacklistInput = validDomains.join('\n')

      setBlacklistInput(nextBlacklistInput)
      setBlacklistBaseline(nextBlacklistInput)
      toast.info({
        title: t('message.save.success.title'),
        timeout: 4000,
        icon: <Info className="size-4" />
      })
    }
  }

  return (
    <SettingRow className="items-start">
      <SettingRowTitle className="min-h-8">
        {t('settings.tool.websearch.blacklist')}
        <HelpTooltip
          content={<span className="whitespace-pre-line">{t('settings.tool.websearch.blacklist_tooltip')}</span>}
        />
      </SettingRowTitle>
      <div className={cn(settingsControlClasses.inlineText, 'ml-auto flex flex-col items-end gap-2')}>
        <Textarea.Input
          aria-label={t('settings.tool.websearch.blacklist')}
          value={blacklistInput}
          onChange={(e) => setBlacklistInput(e.target.value)}
          placeholder="*://*.example.com/*"
          className="max-h-32 min-h-20 text-left text-sm leading-5 shadow-none"
          rows={3}
        />
        {blacklistDirty && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8"
            onClick={() => void updateManualBlacklist(blacklistInput)}>
            {t('common.save')}
          </Button>
        )}
      </div>
      {invalidEntries.length > 0 && (
        <Alert
          className="mt-1"
          message={t('settings.tool.websearch.blacklist_invalid_entries', {
            entries: invalidEntries.join(', ')
          })}
          type="error"
        />
      )}
    </SettingRow>
  )
}
export default BlacklistSettings
