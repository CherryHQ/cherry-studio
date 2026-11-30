import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { getApplicationId, getAppEdition, getPackageEdition, setRuntimeAppEdition } from '../appEdition'

describe('app edition', () => {
  it('preserves the installer identity across both runtime regions', () => {
    const config = parse(readFileSync(path.resolve(import.meta.dirname, '../../../../electron-builder.yml'), 'utf8'))
    for (const region of ['cn', 'global'] as const) {
      setRuntimeAppEdition(region)
      expect(getAppEdition()).toBe(region)
      expect(getApplicationId()).toBe(config.appId)
      expect(getPackageEdition()).toBe('global')
    }
  })
})
