import { writeFileSync } from 'node:fs'

import { engineRuntimes } from '../src/engines'
import { localModels } from '../src/localModels'
import { localRuntimes } from '../src/localRuntimes'
import { LocalModelListSchema, LocalRuntimeListSchema } from '../src/schemas/local-model'
import { stampAndSerialize } from './catalogSerialization.mjs'

const runtimes = stampAndSerialize({ runtimes: localRuntimes, engineRuntimes })
LocalRuntimeListSchema.parse(JSON.parse(runtimes))
const output = stampAndSerialize(localModels)
LocalModelListSchema.parse(JSON.parse(output))
writeFileSync(new URL('../data/local-models.json', import.meta.url), output)
writeFileSync(new URL('../data/local-runtimes.json', import.meta.url), runtimes)
