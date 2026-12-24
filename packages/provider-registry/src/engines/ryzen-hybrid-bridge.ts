import * as z from 'zod'

import { ggufFile } from '../schemas/local-file'
import type { EngineDefinition } from './types'

const id = 'ryzen-hybrid-bridge'
function archiveUrl(version: string, target: string) {
  return `https://github.com/lianshuang-photo/ryzen-hybrid-bridge/releases/download/v${version}/ryzen-hybrid-bridge-${target}.tgz`
}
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
  engine: z.literal(id),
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
      engine: id,
      format: 'gguf' as const,
      ...(plugin.xclbin && { xclbin: plugin.xclbin }),
      runtime: {
        ...runtimeArchive.parse(plugin),
        url: archiveUrl(plugin.version, plugin.target)
      },
      files
    })
  )

const ryzenArchive = ryzen.shape.runtime
  .extend({ engine: ryzen.shape.engine })
  .refine(
    (item) => item.url.includes('/v' + item.version + '/') && item.url.endsWith('-' + item.target + '.tgz'),
    'Runtime asset must match version and target'
  )
const distribution = z
  .union([ryzen, legacyRyzen])
  .and(
    z.object({
      contextWindow: z.number().max(32768),
      inputModalities: z.array(z.literal('text')),
      modelId: z.string().min(1),
      functionCall: z.boolean().optional()
    })
  )
  .refine(
    (model) =>
      model.files.some((file) => file.relPath === 'model.gguf') &&
      Boolean(model.xclbin) === model.files.length > 1 &&
      (model.xclbin || model.runtime.version !== '0.1.0'),
    'Expected a text-only GGUF with a GPU-capable runtime or matching NPU weights and kernel'
  )
  .transform((model, ctx) => {
    // Early preview installations predate explicit template metadata.
    const preview = model.modelId === 'qwen3-5-4b' || model.modelId === 'qwen3-5-9b'
    const template = model.template ?? (preview ? 'qwen3.5' : undefined)
    if (!template) {
      ctx.addIssue({ code: 'custom', path: ['template'], message: 'Missing Ryzen chat template' })
      return z.NEVER
    }
    return {
      ...model,
      template,
      functionCall: model.functionCall ?? preview,
      files: model.files.map((file) => ({ ...file, key: file.relPath === 'model.gguf' ? 'weights' : file.relPath }))
    }
  })

export default {
  distribution,
  archive: ryzenArchive,
  id,
  version: '0.1.2',
  archiveUrl,
  platforms: [
    {
      target: 'linux-x64',
      sizeBytes: 110174099,
      sha256: '5dec97eb676226f5d2a73c30bc7287c6dba383eaa013f7d0fd1a945b913d72b0'
    },
    {
      target: 'win32-x64',
      sizeBytes: 70387649,
      sha256: '0f1774a275e612239d773f599efe11ada75ce3214e69e69ffe9a8d46b5696a17'
    }
  ]
} satisfies EngineDefinition
