import { describe, expect, it } from 'vitest'

import { getProviderIconAssetMetrics } from '../provider-icon-metrics'
import { PROVIDER_ICON_META_CATALOG } from '../providers/meta-catalog'

describe('MOSS provider icon metadata', () => {
  it('exposes moss in PROVIDER_ICON_META_CATALOG with generated primary color and tile artwork', () => {
    expect(PROVIDER_ICON_META_CATALOG.moss).toEqual({
      id: 'moss',
      colorPrimary: '#041e2c',
      colorScheme: 'color',
      artworkKind: 'tile'
    })
  })

  it('uses full-canvas tile metrics for moss', () => {
    expect(getProviderIconAssetMetrics({ kind: 'provider', iconId: 'moss' })).toEqual({
      canvasScale: 1,
      kind: 'tile'
    })
  })
})
