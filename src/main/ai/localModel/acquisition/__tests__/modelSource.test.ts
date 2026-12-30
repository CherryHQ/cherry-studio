import { describe, expect, it } from 'vitest'

import {
  applyGithubMirror,
  defaultModelSourceId,
  modelSourceOrder,
  resolveDownloadSourcePreference,
  resolveModelFileUrl
} from '../modelSource'

describe('modelSource', () => {
  it('maps the source preference to the expected default', () => {
    expect(defaultModelSourceId('china-first')).toBe('modelscope')
    expect(defaultModelSourceId('global-first')).toBe('huggingface')
  })

  it('keeps the non-default source as fallback', () => {
    expect(modelSourceOrder('china-first')).toEqual(['modelscope', 'hf-mirror', 'huggingface'])
    expect(modelSourceOrder('global-first')).toEqual(['huggingface', 'hf-mirror', 'modelscope'])
  })

  it('honors an explicit download source override including hf-mirror acceleration', () => {
    expect(modelSourceOrder('global-first', 'hf-mirror')).toEqual(['hf-mirror', 'modelscope', 'huggingface'])
    expect(modelSourceOrder('china-first', 'huggingface')).toEqual(['huggingface', 'hf-mirror', 'modelscope'])
    expect(modelSourceOrder('global-first', 'modelscope')).toEqual(['modelscope', 'hf-mirror', 'huggingface'])
  })

  it('builds HuggingFace file URLs with the {model}/resolve/{revision} route', () => {
    expect(resolveModelFileUrl('huggingface', 'PaddlePaddle/PP-OCRv6_medium_det_onnx', 'inference.onnx')).toBe(
      'https://huggingface.co/PaddlePaddle/PP-OCRv6_medium_det_onnx/resolve/main/inference.onnx'
    )
  })

  it('builds ModelScope file URLs with the models/ prefix and master branch', () => {
    expect(resolveModelFileUrl('modelscope', 'PaddlePaddle/PP-OCRv6_medium_rec_onnx', 'inference.onnx')).toBe(
      'https://www.modelscope.cn/models/PaddlePaddle/PP-OCRv6_medium_rec_onnx/resolve/master/inference.onnx'
    )
  })

  it('uses an explicit immutable revision when the catalog provides one', () => {
    expect(resolveModelFileUrl('hf-mirror', 'org/model', 'model.onnx', 'a'.repeat(40))).toBe(
      `https://hf-mirror.com/org/model/resolve/${'a'.repeat(40)}/model.onnx`
    )
  })

  it('prepends githubMirror only for github.com URLs while keeping direct fallback', () => {
    expect(
      applyGithubMirror(
        ['https://www.modelscope.cn/models/a/b/f', 'https://github.com/org/repo/releases/download/v1/f.tgz'],
        'https://ghproxy.example'
      )
    ).toEqual([
      'https://www.modelscope.cn/models/a/b/f',
      'https://ghproxy.example/https://github.com/org/repo/releases/download/v1/f.tgz',
      'https://github.com/org/repo/releases/download/v1/f.tgz'
    ])
  })

  it('uses detected egress region when available and falls back to timezone when IP detection fails', async () => {
    await expect(
      resolveDownloadSourcePreference(
        { detectIsInChina: async () => false, isInChina: async () => false },
        'Asia/Shanghai'
      )
    ).resolves.toBe('global-first')

    await expect(
      resolveDownloadSourcePreference(
        {
          detectIsInChina: async () => {
            throw new Error('blocked')
          },
          isInChina: async () => false
        },
        'Asia/Shanghai'
      )
    ).resolves.toBe('china-first')

    await expect(
      resolveDownloadSourcePreference(
        {
          detectIsInChina: async () => {
            throw new Error('blocked')
          },
          isInChina: async () => false
        },
        'America/New_York'
      )
    ).resolves.toBe('global-first')
  })
})
