import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { getApplicationId, getPackageEdition } from '../appEdition'

describe('app edition', () => {
  it('reports the unified installer identity', () => {
    const config = parse(readFileSync(path.resolve(import.meta.dirname, '../../../../electron-builder.yml'), 'utf8'))
    expect(getApplicationId()).toBe(config.appId)
    expect(getPackageEdition()).toBe('global')
  })
})
