import { officialProfiles } from './hardware-profiles'
import { expandEngineModels } from './local-models/expand'
import { gemma4, gemma4E4b } from './local-models/gemma'
import { liquid } from './local-models/liquid'
import { minicpm } from './local-models/minicpm'
import { openai } from './local-models/openai'
import { qwen, qwenMlx, qwenEngineModels } from './local-models/qwen'

export const localModels = {
  engineModels: expandEngineModels(qwenEngineModels),
  models: [...liquid, ...gemma4E4b, ...openai, ...qwen, ...gemma4, ...minicpm, ...qwenMlx],
  officialProfiles
}
