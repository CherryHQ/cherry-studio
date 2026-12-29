import { type FC, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { useTheme } from '@renderer/hooks/useTheme'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/pages/settings/settingsStyles'
import { getWebSearchCapabilityTitleKey } from '@renderer/utils/webSearchProviderMeta'
import type { WebSearchCapability } from '@shared/data/preference/preferenceTypes'
import { getWebSearchProviderReadiness } from '@shared/utils/webSearch'

import { ToolSourceSettings } from './components/ToolSourceSettings'
import { WebSearchGeneralSettings } from './components/WebSearchGeneralSettings'
import { WebSearchProviderSetting } from './components/WebSearchProviderSetting'
import { useWebSearchProviderLists } from './hooks/useWebSearchProviderLists'

const WebSearchSettings: FC = () => {
  const { t } = useTranslation()
  const { theme } = useTheme()
  const instanceId = useId()
  const [expandedCapability, setExpandedCapability] = useState<WebSearchCapability | null>(null)
  const {
    defaultFetchUrlsProvider,
    defaultSearchKeywordsProvider,
    featureSections,
    providerOverrides,
    setApiKeys,
    setBasicAuth,
    setCapabilityApiHost,
    setDefaultFetchUrlsProvider,
    setDefaultSearchKeywordsProvider,
    updateProvider
  } = useWebSearchProviderLists()

  return (
    <SettingsContentColumn theme={theme}>
      <SettingsPageHeader title={t('settings.tool.websearch.title')} help={t('settings.tool.websearch.description')} />
      <ToolSourceSettings />
      {featureSections.length > 0 && (
        <SettingGroup variant="plain" className={settingsFlatGroupClassName}>
          <SettingTitle role="heading" aria-level={2}>
            {t('settings.tool.websearch.providers')}
          </SettingTitle>
          <SettingDivider className={settingsFlatDividerClassName} />
          {featureSections.map((section) => {
            const defaultProvider =
              section.capability === 'fetchUrls'
                ? defaultFetchUrlsProvider
                : section.capability === 'searchImages'
                  ? // Image search is not wired into chat dispatch, so it has no persisted default provider.
                    undefined
                  : defaultSearchKeywordsProvider
            const selectedEntry =
              section.entries.find((entry) => entry.provider.id === defaultProvider?.id) ?? section.entries[0]

            if (!selectedEntry) {
              return null
            }

            const sectionTitle = t(getWebSearchCapabilityTitleKey(section.capability))
            const sectionTitleId = `web-search-${instanceId}-${section.capability}-title`
            const configurationId = `web-search-${instanceId}-${section.capability}-configuration`
            const actionId = `web-search-${instanceId}-${section.capability}-action`
            const expanded = expandedCapability === section.capability
            const { ready } = getWebSearchProviderReadiness(selectedEntry.provider, section.capability)

            return (
              <section key={section.capability} aria-labelledby={sectionTitleId}>
                <SettingRow className="gap-x-3">
                  <SettingRowTitle>
                    <span id={sectionTitleId} role="heading" aria-level={3} className="font-medium">
                      {sectionTitle}
                    </span>
                    {!ready && (
                      <span className="text-xs text-muted-foreground">
                        {t('settings.tool.websearch.needs_configuration')}
                      </span>
                    )}
                  </SettingRowTitle>
                  <div className="ml-auto flex min-w-0 max-w-full items-center justify-end gap-3">
                    <OverflowTitle title={selectedEntry.provider.name}>
                      <span className="min-w-0 truncate text-sm text-muted-foreground">
                        {selectedEntry.provider.name}
                      </span>
                    </OverflowTitle>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="grid h-8 place-items-center"
                      aria-expanded={expanded}
                      aria-controls={configurationId}
                      aria-labelledby={`${actionId} ${sectionTitleId}`}
                      onClick={() => setExpandedCapability(expanded ? null : section.capability)}>
                      <span id={actionId} className="col-start-1 row-start-1">
                        {t(expanded ? 'common.collapse' : 'marketplace.configure')}
                      </span>
                      <span aria-hidden className="invisible col-start-1 row-start-1">
                        {t(expanded ? 'marketplace.configure' : 'common.collapse')}
                      </span>
                    </Button>
                  </div>
                </SettingRow>
                <SettingDivider className={settingsFlatDividerClassName} />
                <div id={configurationId} hidden={!expanded}>
                  <WebSearchProviderSetting
                    key={selectedEntry.key}
                    entry={selectedEntry}
                    entries={section.entries}
                    providerOverrides={providerOverrides}
                    sectionTitle={sectionTitle}
                    onSetApiKeys={setApiKeys}
                    onSetBasicAuth={setBasicAuth}
                    onSetCapabilityApiHost={setCapabilityApiHost}
                    onSetDefaultProvider={
                      section.capability === 'fetchUrls'
                        ? setDefaultFetchUrlsProvider
                        : section.capability === 'searchImages'
                          ? // No persisted default exists for image search; the section configures credentials only.
                            () => Promise.resolve()
                          : setDefaultSearchKeywordsProvider
                    }
                    onUpdateProvider={updateProvider}
                  />
                  {section.capability === 'searchKeywords' && <WebSearchGeneralSettings />}
                </div>
              </section>
            )
          })}
        </SettingGroup>
      )}
    </SettingsContentColumn>
  )
}

export default WebSearchSettings
