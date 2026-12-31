import { openaiCompatible } from './_api'
import { defineCreator } from './types'

export default defineCreator({
  id: 'zhipu',
  name: 'Zhipu / Z.ai (GLM)',
  fetchModels: openaiCompatible('zhipu', 'ZHIPU_API_KEY'),
  modelsDevProviders: ['zhipuai', 'zai'],
  families: ['glm'],
  idPrefixes: ['glm', 'cogview', 'cogvideo', 'codegeex', 'chatglm'],
  reasoningFamilies: [
    // GLM-5.3 and GLM-5.4 models always reason; the API exposes only low/high/max effort.
    { pattern: 'glm-5[.-][34](?:-|$)', effort: ['low', 'high', 'max'], toggle: false },
    // GLM-5 and GLM-4.5/4.6/4.7. Unanchored to handle provider-prefixed ids.
    // On/off only — bigmodel's API has no thinking budget parameter; depth
    // control is GLM-5.2's reasoning_effort (declared upstream per SKU).
    { pattern: 'glm-?5|glm-4[.-][567]', toggle: true },
    // Membership profiles (no knobs): reasoning SKUs beyond the knob rules above.
    { pattern: 'glm-zero-preview' },
    { pattern: 'glm-z1' }
  ],
  models: [
    { id: 'glm-4', name: 'GLM-4', capabilities: ['function-call'], contextWindow: 131072 },
    { id: 'glm-4-plus', name: 'GLM-4-Plus', capabilities: ['function-call'], contextWindow: 131072 },
    { id: 'glm-4-air', name: 'GLM-4-Air', capabilities: ['function-call'], contextWindow: 131072 },
    { id: 'glm-4-airx', name: 'GLM-4-AirX', capabilities: ['function-call'], contextWindow: 8192 },
    { id: 'glm-4-flash', name: 'GLM-4-Flash', capabilities: ['function-call'], contextWindow: 131072 },
    { id: 'glm-4-flashx', name: 'GLM-4-FlashX', capabilities: ['function-call'], contextWindow: 131072 },
    { id: 'glm-4-long', name: 'GLM-4-Long', capabilities: ['function-call'], contextWindow: 1024000 },
    { id: 'glm-3-turbo', name: 'GLM-3-Turbo', capabilities: ['function-call'], contextWindow: 131072 },
    {
      id: 'glm-4v',
      name: 'GLM-4V',
      capabilities: ['image-recognition'],
      inputModalities: ['text', 'image'],
      contextWindow: 8192
    },
    {
      id: 'glm-4v-plus',
      name: 'GLM-4V-Plus',
      capabilities: ['image-recognition'],
      inputModalities: ['text', 'image'],
      contextWindow: 8192
    },
    {
      id: 'glm-4v-flash',
      name: 'GLM-4V-Flash',
      capabilities: ['image-recognition'],
      inputModalities: ['text', 'image'],
      contextWindow: 8192
    },
    {
      id: 'glm-4-1v',
      name: 'GLM-4.1V-Thinking',
      capabilities: ['reasoning', 'image-recognition'],
      inputModalities: ['text', 'image'],
      contextWindow: 65536
    },
    { id: 'glm-z1', name: 'GLM-Z1', capabilities: ['reasoning'], contextWindow: 131072 },
    { id: 'glm-z1-air', name: 'GLM-Z1-Air', capabilities: ['reasoning'], contextWindow: 131072 },
    { id: 'glm-z1-airx', name: 'GLM-Z1-AirX', capabilities: ['reasoning'], contextWindow: 131072 },
    { id: 'glm-z1-flash', name: 'GLM-Z1-Flash', capabilities: ['reasoning'], contextWindow: 131072 },
    {
      id: 'glm-5-3',
      name: 'GLM 5.3',
      capabilities: ['function-call', 'reasoning', 'structured-output'],
      maxOutputTokens: 131072
    },
    {
      id: 'glm-5-4',
      name: 'GLM-5.4',
      capabilities: [
        'function-call',
        'reasoning',
        'image-recognition',
        'video-recognition',
        'structured-output',
        'file-input'
      ],
      maxOutputTokens: 131072
    },
    {
      id: 'glm-5-3-flash',
      name: 'GLM-5.3-Flash',
      family: 'glm',
      capabilities: [
        'function-call',
        'reasoning',
        'image-recognition',
        'video-recognition',
        'structured-output',
        'file-input'
      ],
      inputModalities: ['text', 'image', 'video'],
      outputModalities: ['text'],
      contextWindow: 1000000,
      maxOutputTokens: 131072,
      openWeights: true
    },
    {
      // TokenHub's enhanced lightweight multimodal tier (cloud.tencent.com/document/product/1823/132061):
      // same 1M context / 128K output envelope as glm-5-3-flash, always-on reasoning.
      id: 'glm-5-3-flashx',
      name: 'GLM-5.3-FlashX',
      family: 'glm',
      capabilities: [
        'function-call',
        'reasoning',
        'image-recognition',
        'video-recognition',
        'structured-output',
        'file-input'
      ],
      inputModalities: ['text', 'image', 'video'],
      outputModalities: ['text'],
      contextWindow: 1000000,
      maxOutputTokens: 131072,
      openWeights: true
    },
    { id: 'embedding-3', name: 'Embedding-3', outputModalities: ['vector'], contextWindow: 8192 },
    {
      id: 'cogview-4',
      name: 'cogview-4',
      capabilities: ['image-generation'],
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              customSize: {
                maxSide: 2048,
                minSide: 512,
                pairedEnumKey: 'size',
                type: 'size'
              },
              negativePrompt: {
                multiline: true,
                type: 'text'
              },
              numImages: {
                default: 1,
                max: 1,
                min: 1,
                type: 'range'
              },
              quality: {
                options: ['standard', 'hd'],
                type: 'enum'
              },
              seed: {
                type: 'text'
              },
              size: {
                default: '1024x1024',
                options: ['1024x1024', '768x1344', '864x1152', '1344x768', '1152x864', '1440x720', '720x1440'],
                render: 'chips',
                type: 'enum'
              }
            }
          }
        }
      }
    },
    {
      id: 'glm-image',
      name: 'glm-image',
      capabilities: ['image-generation'],
      inputModalities: ['text'],
      outputModalities: ['image'],
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              addWatermark: {
                type: 'switch'
              },
              size: {
                default: '1280x1280',
                options: ['1280x1280', '1568x1056', '1056x1568', '1472x1088', '1088x1472', '1728x960', '960x1728'],
                render: 'chips',
                type: 'enum'
              }
            }
          }
        }
      }
    }
  ]
})
