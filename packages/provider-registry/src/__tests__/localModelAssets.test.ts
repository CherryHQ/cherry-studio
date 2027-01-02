import { describe, expect, it } from 'vitest'

import { bundledModelAssets } from '../localModelAssets'

describe('kokoro bundle install order', () => {
  const files = bundledModelAssets['kokoro-multi-lang-v1.1'].files.map((file) => file.relPath)

  it('keeps the lexicons first so an interrupted download is visibly incomplete', () => {
    expect(files.slice(0, 2)).toEqual(['lexicon-us-en.txt', 'lexicon-zh.txt'])
  })

  it('writes the Chinese eSpeak data before the English voice data and base tables', () => {
    expect(files.indexOf('espeak-ng-data/cmn_dict')).toBeLessThan(files.indexOf('espeak-ng-data/lang/gmw/en'))
    expect(files.indexOf('espeak-ng-data/lang/sit/cmn')).toBeLessThan(files.indexOf('espeak-ng-data/phondata'))
  })

  it('lands the weights after everything that loads them', () => {
    expect(files.indexOf('model.onnx')).toBeGreaterThan(files.indexOf('espeak-ng-data/en_dict'))
    expect(files.indexOf('voices.bin')).toBeGreaterThan(files.indexOf('model.onnx'))
    expect(files.at(-1)).toBe('LICENSE')
  })
})
