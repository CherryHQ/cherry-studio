import { writeFileSync } from 'node:fs'

import { engineRuntimes } from '../src/engineRuntimes'
import { localModels } from '../src/localModels'
import { localRuntimes } from '../src/localRuntimes'
import { LocalModelListSchema } from '../src/schemas/local-model'
import { stampAndSerialize } from './catalogSerialization.mjs'

const output = stampAndSerialize(localModels)
LocalModelListSchema.parse(JSON.parse(output))
writeFileSync(new URL('../data/local-models.json', import.meta.url), output)
writeFileSync(
  new URL('../data/local-runtimes.json', import.meta.url),
  stampAndSerialize({ runtimes: localRuntimes, engineRuntimes })
)
