import * as z from 'zod'

import { engineRuntimes } from '../engineRuntimes'

const id = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,127}$/)
  .refine((value) => !value.includes('..'))
const text = z.union([z.string().min(1), z.record(z.string(), z.string())])
const fit = z.enum(['recommended', 'runnable', 'not_recommended', 'unverified'])
const recommendation = z.object({
  id,
  fit: fit.nullish(),
  priority: z.number().optional(),
  contextSize: z.int32().positive().optional(),
  reason: text.optional()
})
const license = z.object({ spdx: z.string(), url: z.string() })
const upstream = z.object({ url: z.string(), revision: z.string() })
const mlxFiles = new Set([
  'model.safetensors',
  'chat_template.jinja',
  'config.json',
  'model.safetensors.index.json',
  'preprocessor_config.json',
  'processor_config.json',
  'tokenizer.json',
  'tokenizer_config.json'
])
const ggufFile = z.object({
  key: z.string().optional(),
  relPath: z
    .string()
    .refine(
      (value) =>
        value.toLowerCase().endsWith('.gguf') &&
        !/[\\:]/.test(value) &&
        value.split('/').every((part) => part && part !== '.' && part !== '..')
    ),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  sizeBytes: z.int().positive(),
  sources: z
    .array(
      z.object({
        source: z.enum(['huggingface', 'hf-mirror', 'modelscope']),
        repo: z.string().trim().min(1),
        revision: z.string().min(1).default('main'),
        remoteFile: z.string().min(1).optional()
      })
    )
    .min(1)
})

const mlxFile = ggufFile.extend({ relPath: z.string().refine((name) => mlxFiles.has(name)) })
const engineFile = ggufFile.extend({
  relPath: z.string().regex(/^(?:model\.gguf|npu(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)+)$/)
})
const runtimeArchive = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  sha256: ggufFile.shape.sha256,
  sizeBytes: ggufFile.shape.sizeBytes,
  target: z.enum(['linux-x64', 'win32-x64'])
})
const xclbin = z.enum(['Qwen3.5-4B-NPU2', 'Qwen3.5-9B-Acc16-NPU2']).optional()
const ryzen = z.object({
  format: z.literal('gguf'),
  engine: z.literal('ryzen-hybrid-bridge'),
  architecture: z.never().optional(),
  xclbin,
  template: z.literal('qwen3.5').optional(),
  runtime: runtimeArchive.extend({
    url: z
      .string()
      .regex(
        /^https:\/\/github\.com\/lianshuang-photo\/ryzen-hybrid-bridge\/releases\/download\/v\d+\.\d+\.\d+\/[\w.-]+\.tgz$/
      )
  }),
  files: z.array(engineFile).min(1)
})

// Preview catalogs and saved installations used a plugin envelope.
const legacyRyzen = z
  .object({
    format: z.literal('engine-v1'),
    engine: z.literal('external'),
    plugin: runtimeArchive.extend({ id: z.literal('ryzen'), xclbin }),
    files: ryzen.shape.files
  })
  .transform(
    ({ plugin, files }): z.infer<typeof ryzen> => ({
      engine: 'ryzen-hybrid-bridge' as const,
      format: 'gguf' as const,
      ...(plugin.xclbin && { xclbin: plugin.xclbin }),
      runtime: {
        ...runtimeArchive.parse(plugin),
        url: `https://github.com/lianshuang-photo/ryzen-hybrid-bridge/releases/download/v${plugin.version}/ryzen-hybrid-bridge-${plugin.target}.tgz`
      },
      files
    })
  )

const distribution = z.union([
  ryzen,
  legacyRyzen,
  z.object({
    format: z.literal('safetensors'),
    engine: z.literal('mlx'),
    architecture: z.literal('qwen3_5'),
    files: z.array(mlxFile).length(mlxFiles.size)
  }),
  z.object({
    format: z.literal('gguf'),
    engine: z.enum(['llama-server', 'node-llama-cpp']).optional(),
    architecture: z.never().optional(),
    files: z.array(ggufFile).min(1)
  })
])

export const LocalModelReleaseSchema = recommendation
  .extend({
    preset: z.boolean().optional(),
    modelId: z.string().min(1),
    name: text,
    summary: text.optional(),
    vendor: z.string().optional(),
    quant: z.string().optional(),
    repoLinks: z.array(z.string()).optional(),
    group: z.string().min(1),
    contextWindow: z.int32().positive(),
    inputModalities: z.array(z.enum(['text', 'image', 'video', 'audio'])).min(1),
    functionCall: z.boolean().optional(),
    thinkingToggle: z.boolean().optional(),
    tunedFor: z.enum(['amd', 'nvidia', 'intel', 'apple']).nullish(),
    sampling: z
      .object({
        temperature: z.number().nonnegative(),
        topP: z.number().min(0).max(1),
        topK: z.int32().nonnegative(),
        presencePenalty: z.number()
      })
      .default({ temperature: 0.7, topP: 0.9, topK: 40, presencePenalty: 0 }),
    provenance: z.object({ license, upstream, conversion: upstream.extend({ license }).optional() }).optional()
  })
  .and(distribution)
  .transform((model, ctx) => {
    const paths = new Set(model.files.map((file) => file.relPath.toLowerCase()))
    if (paths.size !== model.files.length) {
      ctx.addIssue({ code: 'custom', path: ['files'], message: 'Expected distinct model files' })
      return z.NEVER
    }
    const files = model.files.map((file) => {
      const sources = file.sources.map((source) => ({ ...source, remoteFile: source.remoteFile ?? file.relPath }))
      return { ...file, sources: [sources[0], ...sources.slice(1)] as const }
    })
    const contextSize = Math.min(model.contextSize ?? 32_768, model.contextWindow)
    const repoLinks = model.repoLinks?.length
      ? model.repoLinks
      : [...new Set(files.flatMap((file) => file.sources.map((source) => source.repo)))]
    if (model.engine === 'ryzen-hybrid-bridge') {
      if (
        !paths.has('model.gguf') ||
        Boolean(model.xclbin) !== files.length > 1 ||
        (!model.xclbin && model.runtime.version === '0.1.0') ||
        model.contextWindow > 32768 ||
        model.inputModalities.some((m) => m !== 'text') ||
        model.functionCall
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'Expected a text-only GGUF with a GPU-capable runtime or matching NPU weights and kernel'
        })
        return z.NEVER
      }
      return {
        ...model,
        contextSize,
        repoLinks,
        files: files.map((file) => ({
          ...file,
          key: file.relPath === 'model.gguf' ? 'weights' : file.relPath
        }))
      }
    }
    if (model.format === 'safetensors') {
      if (model.inputModalities.some((m) => m !== 'text' && m !== 'image')) {
        ctx.addIssue({
          code: 'custom',
          path: ['inputModalities'],
          message: 'MLX Qwen3.5 supports text and image input'
        })
        return z.NEVER
      }
      return {
        ...model,
        contextSize,
        repoLinks,
        files: files.map((file) => ({ ...file, key: file.relPath === 'model.safetensors' ? 'weights' : file.relPath }))
      }
    }
    let weights = 0
    const ggufFiles = files.map((file) => {
      const projector = file.key === 'projector' || /mmproj/i.test(file.relPath)
      const key = projector ? 'projector' : ++weights === 1 ? 'weights' : `weights-${weights}`
      return { ...file, key }
    })
    const projectors = files.length - weights
    if (!weights || projectors > 1 || (!projectors && model.inputModalities.some((m) => m !== 'text'))) {
      ctx.addIssue({
        code: 'custom',
        path: ['files'],
        message: 'Expected weights and a single projector for media input'
      })
      return z.NEVER
    }
    if (projectors && model.engine === 'node-llama-cpp') {
      ctx.addIssue({ code: 'custom', path: ['engine'], message: 'A projector requires llama-server' })
      return z.NEVER
    }
    const engine = model.engine ?? (projectors ? 'llama-server' : 'node-llama-cpp')
    return { ...model, files: ggufFiles, engine, contextSize, repoLinks }
  })

const pattern = z
  .string()
  .min(1)
  .refine((value) => {
    try {
      new RegExp(value)
      return true
    } catch {
      return false
    }
  })
const profile = z.object({
  profileId: z.string().min(1),
  label: z.string().optional(),
  match: z.object({
    platform: z.string().optional(),
    arch: z.string().optional(),
    cpuPattern: pattern.optional(),
    gpuPattern: pattern.optional(),
    minRamGB: z.number().nonnegative().optional(),
    maxRamGB: z.number().nonnegative().optional(),
    minVramGB: z.number().nonnegative().optional(),
    maxVramGB: z.number().nonnegative().optional()
  }),
  models: z.array(recommendation)
})

const runtimeReference = z.object({ target: z.string(), compatible: z.string().regex(/^\d+\.\d+$/) })
const ryzenArchive = ryzen.shape.runtime
  .extend({ engine: ryzen.shape.engine })
  .refine(
    (item) => item.url.includes('/v' + item.version + '/') && item.url.endsWith('-' + item.target + '.tgz'),
    'Runtime asset must match version and target'
  )
export const LocalRuntimeListSchema = z
  .object({
    version: z.string().min(1),
    engineRuntimes: z
      .array(z.looseObject({ engine: z.string() }))
      .transform((items) => items.filter((item) => item.engine === ryzen.shape.engine.value))
      .pipe(z.array(ryzenArchive))
      .default([])
  })
  .refine(
    ({ engineRuntimes }) =>
      new Set(engineRuntimes.map((r) => r.engine + '/' + r.target)).size === engineRuntimes.length,
    'Duplicate engine runtime'
  )
export type LocalRuntimeCatalog = z.infer<typeof LocalRuntimeListSchema>

export function localModelListSchema(archives = engineRuntimes) {
  return z
    .object({
      version: z.string().min(1),
      models: z.array(LocalModelReleaseSchema.refine((m): boolean => !('runtime' in m))),
      engineModels: z
        .array(z.looseObject({ engine: z.string(), runtime: z.unknown().optional() }))
        .transform((entries, ctx) => {
          const resolved: Extract<LocalModelRelease, { runtime: unknown }>[] = []
          for (const entry of entries) {
            if (entry.engine !== 'external' && entry.engine !== ryzen.shape.engine.value) continue
            const ref = runtimeReference.safeParse(entry.runtime)
            const archive = ref.success
              ? archives.find(
                  (item) =>
                    item.engine === entry.engine &&
                    item.target === ref.data.target &&
                    item.version.startsWith(ref.data.compatible + '.')
                )
              : undefined
            if (ref.success && !archive) continue
            const result = LocalModelReleaseSchema.safeParse(archive ? { ...entry, runtime: archive } : entry)
            if (!result.success || !('runtime' in result.data)) {
              ctx.addIssue({ code: 'custom', message: 'Invalid engine release' })
              return z.NEVER
            }
            resolved.push(result.data)
          }
          return resolved
        })
        .optional(),
      officialProfiles: z.array(profile)
    })
    .refine(({ models, engineModels = [], officialProfiles }) => {
      const ids = new Set(models.map((m) => m.id))
      return (
        new Set([...ids, ...engineModels.map((m) => m.id)]).size === models.length + engineModels.length &&
        new Set(officialProfiles.map((p) => p.profileId)).size === officialProfiles.length &&
        officialProfiles.every((p) => p.models.every((m) => ids.has(m.id)))
      )
    }, 'Duplicate release/profile or unknown recommended release')
}
export const LocalModelListSchema = localModelListSchema()
export type LocalModelRelease = z.infer<typeof LocalModelReleaseSchema>
export type LocalModelCatalog = z.infer<typeof LocalModelListSchema>
