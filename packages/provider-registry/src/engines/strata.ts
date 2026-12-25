import * as z from 'zod'

import { ggufFile } from '../schemas/local-file'
import type { EngineDefinition } from './types'

const id = 'strata'
const target = 'darwin-arm64'
const version = '0.1.94'
const archiveUrl = () =>
  'https://github.com/Niko1221/Strata/releases/download/v0.2.42/strata-engine-0.1.94-macos-arm64-metal.tar.gz'
const preparer = {
  url: 'https://github.com/Niko1221/Strata/releases/download/v0.2.42/strata-control-0.1.94-macos-arm64.tar.gz',
  sizeBytes: 44356400,
  sha256: '5e089f24d0837f1a57cd85d9133a9c7f7b6dd66e377a5807a078fc79b95656f9'
}
const runtime = z.object({
  preparer: z.object({
    url: z.literal(preparer.url),
    sizeBytes: z.literal(preparer.sizeBytes),
    sha256: z.literal(preparer.sha256)
  }),
  target: z.literal(target),
  version: z.string().regex(/^0\.1\.\d+$/),
  sizeBytes: ggufFile.shape.sizeBytes,
  sha256: ggufFile.shape.sha256,
  url: z
    .string()
    .regex(
      /^https:\/\/github\.com\/Niko1221\/Strata\/releases\/download\/v\d+\.\d+\.\d+\/strata-engine-0\.1\.\d+-macos-arm64-metal\.tar\.gz$/
    )
})
const matchesVersion = (item: z.infer<typeof runtime>) =>
  item.url.endsWith('/strata-engine-' + item.version + '-macos-arm64-metal.tar.gz')
const file = (key: string, relPath: string) =>
  ggufFile.extend({ relPath: z.literal(relPath) }).transform((f) => ({ ...f, key }))
const distribution = z.object({
  engine: z.literal(id),
  format: z.literal('gguf'),
  architecture: z.never().optional(),
  runtime: runtime.refine(matchesVersion),
  inputModalities: z.tuple([z.literal('text')]),
  functionCall: z.boolean(),
  files: z.tuple([
    file('weights', 'model-00001-of-00002.gguf'),
    file('ple', 'model-00002-of-00002.gguf'),
    file('tokenizer', 'tokenizer.json'),
    file('tokenizer_config', 'tokenizer_config.json')
  ])
})
export default {
  id,
  version,
  archiveUrl,
  distribution,
  archive: runtime.extend({ engine: z.literal(id) }).refine(matchesVersion),
  platforms: [
    { target, preparer, sizeBytes: 3736908, sha256: '4d7a1996d00acff2ab291745c88b321507abc458a76889088cba686dc6d4524b' }
  ]
} satisfies EngineDefinition
