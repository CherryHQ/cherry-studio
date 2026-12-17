import { describe, expect, it } from 'vitest'

import { browserRequestSchemas } from '../browser'

describe('browser IPC schemas', () => {
  it('rejects renderer-supplied local paths on extension install and password CSV import routes', () => {
    expect(browserRequestSchemas['browser.extensions.install_unpacked'].input.safeParse({}).success).toBe(true)
    expect(
      browserRequestSchemas['browser.extensions.install_unpacked'].input.safeParse({ dirPath: '/tmp/ext' }).success
    ).toBe(false)

    expect(browserRequestSchemas['browser.extensions.install_crx'].input.safeParse({}).success).toBe(true)
    expect(
      browserRequestSchemas['browser.extensions.install_crx'].input.safeParse({ crxPath: '/tmp/ext.crx' }).success
    ).toBe(false)

    expect(browserRequestSchemas['browser.passwords.import_csv'].input.safeParse({}).success).toBe(true)
    expect(
      browserRequestSchemas['browser.passwords.import_csv'].input.safeParse({ csvPath: '/tmp/passwords.csv' }).success
    ).toBe(false)
  })
})
