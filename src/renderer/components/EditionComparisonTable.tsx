import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { EDITION_COMPARISON_ROW_IDS, getEditionComparisonCellKey } from '@renderer/utils/editionInfo'

const ROWS = EDITION_COMPARISON_ROW_IDS.map((id) => ({
  id,
  labelKey: `settings.about.edition.compare.${id}.label`,
  cnKey: getEditionComparisonCellKey(id, 'cn'),
  globalKey: getEditionComparisonCellKey(id, 'global')
}))

/**
 * Shared China vs Global comparison table. Used from the About settings
 * edition section and from the update flow so users can compare without
 * leaving the download/update flow.
 */
export const EditionComparisonTable: FC = () => {
  const { t } = useTranslation()
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-[13px] leading-5">
        <caption className="sr-only">{t('settings.about.edition.compare.title')}</caption>
        <thead>
          <tr className="text-left text-muted-foreground">
            <th scope="col" className="w-[22%] px-2 py-2 font-medium" />
            <th scope="col" className="w-[39%] px-2 py-2 font-medium">
              {t('settings.about.edition.cn')}
            </th>
            <th scope="col" className="w-[39%] px-2 py-2 font-medium">
              {t('settings.about.edition.global')}
            </th>
          </tr>
        </thead>
        <tbody>
          {ROWS.map((row) => (
            <tr key={row.id} className="border-t border-border-subtle align-top">
              <th scope="row" className="px-2 py-2 text-left font-medium text-foreground">
                {t(row.labelKey)}
              </th>
              <td className="px-2 py-2 text-muted-foreground">{t(row.cnKey)}</td>
              <td className="px-2 py-2 text-muted-foreground">{t(row.globalKey)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-3 text-[13px] leading-5 text-muted-foreground">{t('settings.about.edition.compare.subtitle')}</p>
    </div>
  )
}
