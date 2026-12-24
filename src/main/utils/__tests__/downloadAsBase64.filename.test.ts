import { describe, expect, it } from 'vitest'

import { filenameFromContentDisposition } from '../downloadAsBase64'

describe('filenameFromContentDisposition', () => {
  it('decodes an RFC 5987 filename with a language tag', () => {
    expect(filenameFromContentDisposition("attachment; filename*=UTF-8'zh-CN'%E6%8A%A5%E5%91%8A.pdf")).toBe('报告.pdf')
    expect(filenameFromContentDisposition("attachment; filename*=UTF-8'en-US'quarterly%20report.pdf")).toBe(
      'quarterly report.pdf'
    )
  })
})
