import { describe, expect, it } from 'vitest'

import { getEditionDownloadUrl } from '../editionDownload'

describe('editionDownload', () => {
  it('keeps official edition download URLs on the canonical hosts', () => {
    expect(getEditionDownloadUrl('cn')).toBe('https://cherryai.com.cn/download')
    expect(getEditionDownloadUrl('global')).toBe('https://cherryai.com/download')
  })
})
