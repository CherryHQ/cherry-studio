import type { ReasoningEffort } from '../schemas/enums'
import { openaiCompatible } from './_api'
import { defineCreator } from './types'

const step5Efforts: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']

export default defineCreator({
  id: 'stepfun',
  name: 'StepFun',
  fetchModels: openaiCompatible('stepfun', 'STEPFUN_API_KEY'),
  modelsDevProviders: ['stepfun', 'stepfun-ai'],
  idPrefixes: ['step'],
  reasoningFamilies: [
    { pattern: '^step-5$', effort: step5Efforts },
    { pattern: '^step-5-preview$', effort: ['low', 'medium', 'high'] },
    { pattern: 'step-3' },
    { pattern: 'step-r1-v-mini' }
  ],
  models: [
    {
      id: 'step-5',
      name: 'Step 5',
      capabilities: ['reasoning', 'function-call', 'image-recognition', 'video-recognition'],
      inputModalities: ['text', 'image', 'video'],
      outputModalities: ['text'],
      reasoning: { controls: [{ kind: 'effort', values: step5Efforts }] }
    },
    // TokenHub-served flagship preview (1M context, text/image/video in, always-on
    // reasoning). Hand-listed to pin the TokenHub-relevant identity; upstream
    // listings enrich the remaining metadata at generation time. Reasoning is
    // pinned to the documented low/medium/high tiers: upstream currently reports
    // a broader vocabulary (none/minimal/xhigh/max) that would otherwise leak onto
    // the shared row and break the existing StepFun composer contract.
    {
      id: 'step-5-preview',
      name: 'Step 5 Preview',
      capabilities: ['reasoning', 'function-call', 'image-recognition', 'video-recognition'],
      inputModalities: ['text', 'image', 'video'],
      outputModalities: ['text'],
      contextWindow: 1048576,
      reasoning: { controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }] }
    }
  ]
})
