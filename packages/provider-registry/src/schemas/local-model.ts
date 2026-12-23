import * as z from 'zod'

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
const file = z.object({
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

export const LocalModelReleaseSchema = recommendation
  .extend({
    engine: z.enum(['llama-server', 'node-llama-cpp']).optional(),
    preset: z.boolean().optional(),
    modelId: z.string().min(1),
    format: z.literal('gguf'),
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
    provenance: z.object({ license, upstream, conversion: upstream.extend({ license }).optional() }).optional(),
    files: z.array(file).min(1)
  })
  .transform((model, ctx) => {
    let weights = 0
    const files = model.files.map((file) => {
      const projector = file.key === 'projector' || /mmproj/i.test(file.relPath)
      const key = projector ? 'projector' : ++weights === 1 ? 'weights' : `weights-${weights}`
      const sources = file.sources.map((source) => ({ ...source, remoteFile: source.remoteFile ?? file.relPath }))
      return { ...file, key, sources: [sources[0], ...sources.slice(1)] as const }
    })
    const projectors = files.length - weights
    const paths = new Set(files.map((file) => file.relPath.toLowerCase()))
    if (
      paths.size !== files.length ||
      !weights ||
      projectors > 1 ||
      (!projectors && model.inputModalities.some((m) => m !== 'text'))
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['files'],
        message: 'Expected distinct weights and a single projector for media input'
      })
      return z.NEVER
    }
    if (projectors && model.engine === 'node-llama-cpp') {
      ctx.addIssue({ code: 'custom', path: ['engine'], message: 'A projector requires llama-server' })
      return z.NEVER
    }
    const engine = model.engine ?? (projectors ? 'llama-server' : 'node-llama-cpp')
    return {
      ...model,
      files,
      engine,
      contextSize: Math.min(model.contextSize ?? 32_768, model.contextWindow),
      repoLinks: model.repoLinks?.length
        ? model.repoLinks
        : [...new Set(files.flatMap((file) => file.sources.map((source) => source.repo)))]
    }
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

export const LocalModelListSchema = z
  .object({
    version: z.string().min(1),
    models: z.array(LocalModelReleaseSchema),
    officialProfiles: z.array(profile)
  })
  .refine(({ models, officialProfiles }) => {
    const ids = new Set(models.map((m) => m.id))
    return (
      ids.size === models.length &&
      new Set(officialProfiles.map((p) => p.profileId)).size === officialProfiles.length &&
      officialProfiles.every((p) => p.models.every((m) => ids.has(m.id)))
    )
  }, 'Duplicate release/profile or unknown recommended release')

export type LocalModelRelease = z.infer<typeof LocalModelReleaseSchema>
export type LocalModelCatalog = z.infer<typeof LocalModelListSchema>
