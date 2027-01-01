import { API } from '@typescript/native/sync'
import { afterAll, describe, expect, it } from 'vitest'

import { collectMainTranslationKeys } from '../i18n-main-keys'

describe('main translation key coverage', () => {
  const api = new API()
  afterAll(() => api.close())

  it('ignores regexes, comments and quoted examples while retaining real keys', () => {
    const source = `import { t } from '@main/i18n'
      const regex = /[ci]t(?:e)?/
      const example = "t(variable)"
      // t(dynamic)
      t('common.channel_stopped')`
    expect(collectMainTranslationKeys(api, source, 'listener.ts')).toEqual({
      keys: ['common.channel_stopped'],
      dynamic: []
    })
  })

  it('reports dynamic calls and follows the imported translator alias', () => {
    const source = `import { t as translate } from '@main/i18n'
      translate('common.known')
      translate(variable)`
    expect(collectMainTranslationKeys(api, source, 'alias.ts')).toEqual({
      keys: ['common.known'],
      dynamic: ['translate(variable)']
    })
  })

  it('ignores type-only translator imports', () => {
    const source = `import type { t } from '@main/i18n'
      t(variable)`
    expect(collectMainTranslationKeys(api, source, 'type-only.ts')).toEqual({ keys: [], dynamic: [] })
  })

  it('does not treat another module or an object method as the main translator', () => {
    expect(collectMainTranslationKeys(api, "import { t } from 'other'; t(variable)", 'other.ts')).toEqual({
      keys: [],
      dynamic: []
    })
    expect(collectMainTranslationKeys(api, "import { t } from '@main/i18n'; object.t(variable)", 'object.ts')).toEqual({
      keys: [],
      dynamic: []
    })
  })

  it('collects a key handed to a localizable-message helper, nested params included', () => {
    const source = `import { LocalizableError } from './localizableMessage'
      throw new LocalizableError({
        key: 'binary.manager.record_failed',
        params: { reason: { key: 'binary.manager.reason_denied' } }
      })`
    expect(collectMainTranslationKeys(api, source, 'manager.ts')).toEqual({
      keys: ['binary.manager.record_failed', 'binary.manager.reason_denied'],
      dynamic: []
    })
  })

  it('leaves unrelated key properties of the same file out of the catalog', () => {
    const source = `import { LocalizableError } from './localizableMessage'
      const cache = { key: 'cache.entry' }
      throw new LocalizableError({ key: 'binary.manager.record_failed' })`
    expect(collectMainTranslationKeys(api, source, 'manager.ts')).toEqual({
      keys: ['binary.manager.record_failed'],
      dynamic: []
    })
  })

  it('collects keys returned as stored diagnostic values', () => {
    const source = `import { type LocalizableMessage } from './localizableMessage'
      function runnabilityFailure(): LocalizableMessage | undefined {
        return { key: 'binary.verification.no_runnable_shim' }
      }
      const factory = () => ({ key: 'binary.verification.no_active_installation' })`
    expect(collectMainTranslationKeys(api, source, 'binary.ts')).toEqual({
      keys: ['binary.verification.no_runnable_shim', 'binary.verification.no_active_installation'],
      dynamic: []
    })
  })

  it('leaves a key nested inside an unrelated returned payload out of the catalog', () => {
    const source = `import { LocalizableError } from './localizableMessage'
      function payload() {
        return { ok: true, cache: { key: 'cache.entry' } }
      }
      function wrapped(helper: (value: unknown) => void) {
        return helper({ key: 'cache.entry' })
      }
      throw new LocalizableError({ key: 'binary.manager.record_failed' })`
    expect(collectMainTranslationKeys(api, source, 'manager.ts')).toEqual({
      keys: ['binary.manager.record_failed'],
      dynamic: []
    })
  })

  it('collects a key built into a local explicitly typed as the stored message', () => {
    const source = `import { type LocalizableMessage } from './localizableMessage'
      function detail(): LocalizableMessage {
        const message: LocalizableMessage = { key: 'binary.manager.typed_local' }
        return message
      }
      const note = 'see LocalizableMessage docs'
      const cache = { key: 'cache.entry' }`
    expect(collectMainTranslationKeys(api, source, 'manager.ts')).toEqual({
      keys: ['binary.manager.typed_local'],
      dynamic: []
    })
  })
})
