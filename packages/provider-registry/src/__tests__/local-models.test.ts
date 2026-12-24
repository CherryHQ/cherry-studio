import { describe, it, expect } from 'vitest'

import data from '../../data/local-models.json'
import runtimeData from '../../data/local-runtimes.json'
import { stampAndSerialize } from '../../scripts/catalogSerialization.mjs'
import { engineRuntimes } from '../engines'
import { resolveHardwareProfiles } from '../hardware-profiles'
import { expandEngineModels } from '../local-models/expand'
import { qwenEngineModels } from '../local-models/qwen'
import { localModels } from '../localModels'
import { localRuntimes } from '../localRuntimes'
import { LocalModelListSchema, LocalModelReleaseSchema } from '../schemas/local-model'

describe('local releases', () => {
  it('ships the validated offline catalog with its content version', () => {
    expect(data).toEqual(JSON.parse(stampAndSerialize(localModels)))
    expect(runtimeData).toEqual(JSON.parse(stampAndSerialize({ runtimes: localRuntimes, engineRuntimes })))
  })
  it('resolves renamed releases by variant and rejects missing or ambiguous authored variants', () => {
    const variant = localModels.models.find((m) => m.id === 'qwen3-4b-instruct-2507-q4_k_m')!
    const profile = [{ profileId: 'test', match: {}, models: [{ variant }] }]
    const renamed = { ...variant, id: 'renamed' }
    expect(resolveHardwareProfiles([renamed], profile)[0].models[0]).toMatchObject({
      id: 'renamed',
      modelId: variant.modelId
    })
    expect(() => resolveHardwareProfiles([], profile)).toThrow(/test:.*found 0/)
    expect(() => resolveHardwareProfiles([variant, renamed], profile)).toThrow(/test:.*found 2/)
  })

  it('keeps a downloaded catalog usable when a profile references a retired release', () => {
    const profile = { profileId: 'test', match: {}, models: [{ id: 'retired', modelId: 'qwen3-5-4b' }] }
    const parsed = LocalModelListSchema.parse({ ...data, officialProfiles: [profile] })
    expect(parsed.models).toHaveLength(data.models.length)
    expect(parsed.officialProfiles[0]).toEqual(profile)
  })

  it('preserves profile translations and accepts legacy string-only labels', () => {
    const profiles = LocalModelListSchema.parse(data).officialProfiles
    const radeon = profiles.find((profile) => profile.profileId === 'amd-880m-32g')!
    expect(radeon.label).toMatchObject({
      'en-US': expect.stringContaining('Lenovo Xiaoxin'),
      'zh-CN': expect.stringContaining('联想小新')
    })
    const legacy = { ...radeon, label: '旧标签' }
    expect(LocalModelListSchema.parse({ ...data, officialProfiles: [legacy] }).officialProfiles[0].label).toBe('旧标签')
  })
  it('restores known preview templates without assigning Qwen to an unrelated model', () => {
    const [release] = LocalModelListSchema.parse(data).engineModels!
    const preview = { ...release, template: undefined, functionCall: undefined }
    expect(LocalModelReleaseSchema.parse(preview)).toMatchObject({ template: 'qwen3.5', functionCall: true })
    expect(LocalModelReleaseSchema.safeParse({ ...preview, modelId: 'other' }).success).toBe(false)
    expect(LocalModelReleaseSchema.safeParse({ ...release, template: 'unknown' }).success).toBe(false)
    expect(LocalModelReleaseSchema.parse({ ...release, functionCall: false }).functionCall).toBe(false)
  })

  it('builds only compatible platform releases and rejects an unresolved engine binding at publication', () => {
    const [linux, windows] = engineRuntimes
    const archives = [linux, { ...windows, version: '0.10.0' }]
    expect(expandEngineModels(qwenEngineModels, archives).map((m) => m.id)).toEqual([
      'ryzen-qwen3.5-4b-ud-iq2_xxs-linux-x64'
    ])
    expect(() => expandEngineModels(qwenEngineModels, archives.slice(1))).toThrow('No compatible runtime')
  })

  it('normalizes split weights and download defaults once, including after a manifest round trip', () => {
    const source = { source: 'huggingface', repo: 'org/model' }
    const file = { sizeBytes: 42, sha256: 'a'.repeat(64), sources: [source] }
    const release = LocalModelReleaseSchema.parse({
      ...data.models[0],
      inputModalities: ['text', 'image'],
      contextWindow: 8192,
      contextSize: undefined,
      sampling: undefined,
      repoLinks: undefined,
      files: [
        { ...file, relPath: 'part1.gguf' },
        { ...file, relPath: 'mmproj.gguf' },
        { ...file, relPath: 'part2.gguf', sources: [{ ...source, revision: 'pinned', remoteFile: 'remote.gguf' }] }
      ]
    })
    expect(release.files.map((f) => f.key)).toEqual(['weights', 'projector', 'weights-2'])
    expect(release.files[0].sources).toEqual([{ ...source, revision: 'main', remoteFile: 'part1.gguf' }])
    expect(release.files[2].sources).toEqual([{ ...source, revision: 'pinned', remoteFile: 'remote.gguf' }])
    expect(release).toMatchObject({
      engine: 'llama-server',
      contextSize: 8192,
      repoLinks: ['org/model'],
      sampling: { temperature: 0.7, topP: 0.9, topK: 40, presencePenalty: 0 }
    })
    expect(LocalModelReleaseSchema.parse(JSON.parse(JSON.stringify(release)))).toEqual(release)
  })

  it('preserves an explicit text engine and rejects an engine incompatible with a projector', () => {
    const text = data.models[0]
    expect(LocalModelReleaseSchema.parse(text).engine).toBe('node-llama-cpp')
    expect(LocalModelReleaseSchema.parse({ ...text, engine: 'llama-server' }).engine).toBe('llama-server')
    const media = data.models.find((m) => m.inputModalities.includes('image'))!
    expect(LocalModelReleaseSchema.safeParse({ ...media, engine: 'node-llama-cpp' }).success).toBe(false)
  })

  it('round-trips MLX installations and rejects incomplete or mixed engine releases', () => {
    const mlx = LocalModelReleaseSchema.parse(data.models.find((m) => m.format === 'safetensors'))
    expect(LocalModelReleaseSchema.parse(JSON.parse(JSON.stringify(mlx)))).toEqual(mlx)
    expect(mlx.files.find((f) => f.key === 'weights')?.relPath).toBe('model.safetensors')
    for (const patch of [
      { engine: 'llama-server' },
      { format: 'gguf' },
      { architecture: undefined },
      { inputModalities: ['video'] },
      { files: mlx.files.filter((f) => f.relPath !== 'tokenizer.json') },
      { files: [...mlx.files, data.models[0].files[0]] }
    ])
      expect(LocalModelReleaseSchema.safeParse({ ...mlx, ...patch }).success).toBe(false)
  })

  it('rejects unusable releases before snapshot activation', () => {
    const { models } = LocalModelListSchema.parse(data)
    const media = models.find((m) => m.inputModalities.includes('image'))!
    const projector = media.files.find((f) => f.key === 'projector')!
    const weight = media.files.find((f) => f.key === 'weights')!
    for (const files of [
      [projector],
      [weight],
      [weight, weight, projector],
      [{ ...weight, sha256: 'bad' }, projector],
      [{ ...weight, relPath: '../weights.gguf' }, projector]
    ]) {
      expect(LocalModelReleaseSchema.safeParse({ ...media, files }).success).toBe(false)
    }
    expect(LocalModelListSchema.safeParse({ ...data, models: [data.models[0], data.models[0]] }).success).toBe(false)
  })
})
