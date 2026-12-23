import { writeFileSync } from 'node:fs'

import { localModels } from '../src/localModels'
import { LocalModelListSchema } from '../src/schemas/local-model'
import { stampAndSerialize } from './catalogSerialization.mjs'

const output = stampAndSerialize(localModels)
LocalModelListSchema.parse(JSON.parse(output))
writeFileSync(new URL('../data/local-models.json', import.meta.url), output)
