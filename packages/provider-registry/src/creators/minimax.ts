import type { ReasoningEffort } from '../schemas/enums'
import { defineCreator } from './types'

const m3Parameters = {
  temperature: { supported: false },
  topP: { supported: false },
  topK: { supported: false },
  frequencyPenalty: false,
  presencePenalty: false,
  maxTokens: true,
  stopSequences: true,
  systemMessage: true
}

const adaptiveEfforts: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']
const flashEfforts: ReasoningEffort[] = ['none', 'low', 'medium', 'high', 'xhigh', 'max']

export default defineCreator({
  id: 'minimax',
  name: 'MiniMax',
  modelsDevProviders: ['minimax', 'minimax-cn'],
  idPrefixes: ['minimax', 'abab'],
  reasoningFamilies: [
    { pattern: '^minimax-m(?:4|3[.-]1-flash)$', effort: adaptiveEfforts, toggle: false },
    { pattern: '^minimax-deepseek-flash$', effort: flashEfforts, toggle: true },
    { pattern: 'minimax-m\\d' }
  ],
  models: [
    {
      id: 'minimax-m4',
      name: 'MiniMax-M4',
      capabilities: ['reasoning', 'function-call', 'image-recognition', 'video-recognition'],
      inputModalities: ['text', 'image', 'video'],
      outputModalities: ['text'],
      contextWindow: 1_000_000,
      maxOutputTokens: 262_144,
      reasoning: { controls: [{ kind: 'effort', values: adaptiveEfforts, default: 'max' }] }
    },
    {
      id: 'minimax-m3-1-flash',
      name: 'MiniMax-M3.1-Flash',
      capabilities: ['reasoning', 'function-call', 'image-recognition', 'video-recognition'],
      inputModalities: ['text', 'image', 'video'],
      outputModalities: ['text'],
      contextWindow: 1_000_000,
      parameterSupport: m3Parameters,
      reasoning: { controls: [{ kind: 'effort', values: adaptiveEfforts, default: 'max' }] }
    },
    {
      id: 'minimax-deepseek-flash',
      name: 'DeepSeek-Flash',
      capabilities: ['reasoning', 'function-call', 'image-recognition'],
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      contextWindow: 1_000_000,
      maxOutputTokens: 393_216,
      reasoning: { controls: [{ kind: 'effort', values: flashEfforts, default: 'max' }] }
    },
    { id: 'minimax-m2-1' },
    {
      id: 'minimax-m3',
      maxOutputTokens: 524288,
      parameterSupport: m3Parameters
    },
    {
      id: 'minimax-h3-image',
      name: 'MiniMax-H3-Image',
      capabilities: ['image-generation'],
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      endpointTypes: ['openai-image-generation', 'openai-image-edit'],
      imageGeneration: {
        modes: {
          edit: {
            maxInputImages: 16,
            supports: {
              numImages: { default: 1, max: 10, min: 1, type: 'range' },
              size: {
                default: '4096x4096',
                options: ['auto', '1024x1024', '2048x2048', '4096x4096'],
                render: 'chips',
                type: 'enum'
              }
            }
          },
          generate: {
            supports: {
              numImages: { default: 1, max: 10, min: 1, type: 'range' },
              size: {
                default: '4096x4096',
                options: ['auto', '1024x1024', '2048x2048', '4096x4096'],
                render: 'chips',
                type: 'enum'
              }
            }
          }
        }
      }
    },
    {
      id: 'image-01',
      name: 'image-01',
      capabilities: ['image-generation'],
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      imageGeneration: {
        modes: {
          edit: {
            supports: {
              addWatermark: { default: false, type: 'switch' },
              aspectRatio: {
                options: ['1:1', '16:9', '4:3', '3:2', '2:3', '3:4', '9:16', '21:9'],
                render: 'chips',
                type: 'enum'
              },
              customSize: { maxSide: 2048, minSide: 512, pairedEnumKey: 'size', type: 'size' },
              numImages: { default: 1, max: 9, min: 1, type: 'range' },
              outputFormat: { default: 'url', options: ['url', 'base64'], type: 'enum' },
              promptEnhancement: { default: false, type: 'switch' },
              seed: { type: 'text' },
              size: { options: ['custom'], type: 'enum' }
            }
          },
          generate: {
            supports: {
              addWatermark: { default: false, type: 'switch' },
              aspectRatio: {
                options: ['1:1', '16:9', '4:3', '3:2', '2:3', '3:4', '9:16', '21:9'],
                render: 'chips',
                type: 'enum'
              },
              customSize: { maxSide: 2048, minSide: 512, pairedEnumKey: 'size', type: 'size' },
              numImages: { default: 1, max: 9, min: 1, type: 'range' },
              outputFormat: { default: 'url', options: ['url', 'base64'], type: 'enum' },
              promptEnhancement: { default: false, type: 'switch' },
              seed: { type: 'text' },
              size: { options: ['custom'], type: 'enum' }
            }
          }
        }
      }
    },
    {
      id: 'image-01-live',
      name: 'image-01-live',
      capabilities: ['image-generation'],
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      imageGeneration: {
        modes: {
          edit: {
            supports: {
              addWatermark: { default: false, type: 'switch' },
              aspectRatio: {
                options: ['1:1', '16:9', '4:3', '3:2', '2:3', '3:4', '9:16'],
                render: 'chips',
                type: 'enum'
              },
              numImages: { default: 1, max: 9, min: 1, type: 'range' },
              outputFormat: { default: 'url', options: ['url', 'base64'], type: 'enum' },
              promptEnhancement: { default: false, type: 'switch' },
              seed: { type: 'text' }
            }
          },
          generate: {
            supports: {
              addWatermark: { default: false, type: 'switch' },
              aspectRatio: {
                options: ['1:1', '16:9', '4:3', '3:2', '2:3', '3:4', '9:16'],
                render: 'chips',
                type: 'enum'
              },
              numImages: { default: 1, max: 9, min: 1, type: 'range' },
              outputFormat: { default: 'url', options: ['url', 'base64'], type: 'enum' },
              promptEnhancement: { default: false, type: 'switch' },
              seed: { type: 'text' }
            }
          }
        }
      }
    }
  ]
})
