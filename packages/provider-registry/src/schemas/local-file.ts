import * as z from 'zod'

export const ggufFile = z.object({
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
