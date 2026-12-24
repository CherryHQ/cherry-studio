import { API } from '@typescript/native/sync'
import { afterAll, describe, expect, it } from 'vitest'

import { collectRendererTranslationKeys } from '../i18n-renderer-keys'

describe('renderer translation key coverage', () => {
  const api = new API()
  afterAll(() => api.close())

  it('collects literal keys from useTranslation, aliased t, and conditionals while ignoring dynamic calls', () => {
    const source = `import { useTranslation } from 'react-i18next'
      export function Panel({ ok, dynamicKey }: { ok: boolean; dynamicKey: string }) {
        const { t, i18n } = useTranslation()
        const { t: translate } = useTranslation(undefined, { lng: 'en-US' })
        // t('ignored.comment')
        const example = "t('ignored.string')"
        return [
          t('agent.right_pane.info.finished_tasks'),
          t(ok ? 'common.yes' : 'common.no'),
          t(dynamicKey),
          t(\`agent.tools.builtin.\${dynamicKey}.label\`),
          translate('common.ok'),
          i18n.t('common.cancel')
        ]
      }`

    expect(collectRendererTranslationKeys(api, source, 'Panel.tsx')).toEqual([
      'agent.right_pane.info.finished_tasks',
      'common.yes',
      'common.no',
      'common.ok',
      'common.cancel'
    ])
  })

  it('collects literal keys from i18next / @renderer/i18n imports and TFunction parameters', () => {
    const source = `import i18n, { type TFunction } from 'i18next'
      import rendererI18n from '@renderer/i18n'
      export function helper(tr: TFunction) {
        return [
          i18n.t('import.error.unknown', { defaultValue: 'Unknown' }),
          rendererI18n.t('import.error.unsupported_format'),
          tr('common.save')
        ]
      }`

    expect(collectRendererTranslationKeys(api, source, 'helper.ts')).toEqual([
      'import.error.unknown',
      'import.error.unsupported_format',
      'common.save'
    ])
  })

  it('collects literal keys from Trans components and ignores custom namespaces', () => {
    const source = `import { Trans, useTranslation } from 'react-i18next'
      import i18n from 'i18next'
      export function PluginView({ ns, ready }: { ns: string; ready: boolean }) {
        const { t } = useTranslation(ns, { useSuspense: false })
        const { t: tPlugin } = useTranslation('plugin:demo')
        const { t: tDefault } = useTranslation('translation')
        return (
          <>
            {t('plugin.only.key')}
            {tPlugin('plugin.literal.key')}
            {tDefault('common.default_ns')}
            {i18n.t('plugin.opt.key', { ns: 'plugin:demo' })}
            <Trans i18nKey="common.trans_key" />
            <Trans i18nKey={ready ? 'common.ready' : 'common.loading'} />
            <Trans ns="plugin:demo" i18nKey="plugin.trans.key" />
          </>
        )
      }`

    expect(collectRendererTranslationKeys(api, source, 'PluginView.tsx')).toEqual([
      'common.default_ns',
      'common.trans_key',
      'common.ready',
      'common.loading'
    ])
  })

  it('ignores non-i18n functions named t and type-only imports', () => {
    const source = `import type { t } from 'i18next'
      function local(t: (key: string) => string) {
        return t('not.a.translation.key')
      }`

    expect(collectRendererTranslationKeys(api, source, 'local.ts')).toEqual([])
  })
})
