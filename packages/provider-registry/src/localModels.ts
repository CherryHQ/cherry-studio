import { resolveHardwareProfiles } from './hardware-profiles'
import { expandLocalModels } from './local-models/expand'
import { gemma4, gemma4E4b } from './local-models/gemma'
import { liquid } from './local-models/liquid'
import { minicpm } from './local-models/minicpm'
import { openai } from './local-models/openai'
import { qwen, qwenMlx } from './local-models/qwen'

const releases = expandLocalModels([...liquid, ...gemma4E4b, ...openai, ...qwen, ...gemma4, ...minicpm, ...qwenMlx])
export const localModels = {
  ...releases,
  officialProfiles: resolveHardwareProfiles([...releases.models, ...releases.engineModels])
}
