import { readFileSync } from 'node:fs'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'

import { getApplicationId, getPackageEdition } from '../appEdition'

describe('app edition', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('reports the unified installer identity', () => {
    const config = parse(readFileSync(path.resolve(import.meta.dirname, '../../../../electron-builder.yml'), 'utf8'))
    expect(getApplicationId()).toBe(config.appId)
    expect(getPackageEdition()).toBe('global')
  })

  it('reflects the build-time package edition', () => {
    vi.stubGlobal('__APP_EDITION__', 'cn')
    expect(getPackageEdition()).toBe('cn')
  })
})
