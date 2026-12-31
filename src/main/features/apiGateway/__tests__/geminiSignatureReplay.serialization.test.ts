import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createVertexMaas } from '@ai-sdk/google-vertex/maas'
import { generateText, type LanguageModelMiddleware, wrapLanguageModel } from 'ai'
import { expect, it } from 'vitest'

import type { AiRequestContext } from '@cherrystudio/model-runtime/runtime'
import { makeModel } from '@main/ai/__tests__/fixtures'
import { toModelMessages } from '@main/ai/messages/messageRules'
import { captureWithFetch } from '@main/ai/provider/custom/__tests__/boundary/captureRequest'
import { collectFromFeatures } from '@main/ai/runtime/aiSdk/params/collectFromFeatures'
import { INTERNAL_FEATURES } from '@main/ai/runtime/aiSdk/params/features/internalFeatures'
import type { RequestScope } from '@main/ai/runtime/aiSdk/params/scope'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { GeminiMessageConverter } from '../adapters/converters/GeminiMessageConverter'

const signed = { text: '\n \t', thoughtSignature: 'c2lnbmF0dXJl' }
const answer = { text: 'Answer.' }

it.each([
  { providerId: 'google', sourceRoute: undefined, replaysSignature: true },
  { providerId: 'google', sourceRoute: 'fixture-route', replaysSignature: true },
  { providerId: 'google', sourceRoute: 'other-route', replaysSignature: false },
  { providerId: 'anthropic', sourceRoute: undefined, replaysSignature: false },
  { providerId: 'google-vertex-maas', sourceRoute: undefined, replaysSignature: false }
] as const)(
  'replays only a compatible signed part for $providerId (source $sourceRoute)',
  async ({ providerId, sourceRoute, replaysSignature }) => {
    const history = new GeminiMessageConverter().toUIMessages({
      contents: [
        { role: 'user', parts: [{ text: 'Question?' }] },
        { role: 'model', parts: [signed, { text: '\t' }, answer] },
        { role: 'user', parts: [{ text: 'Continue.' }] }
      ]
    })
    const signedPart = history[1]?.parts[0]
    if (sourceRoute && signedPart?.type === 'text') {
      signedPart.providerMetadata = { ...signedPart.providerMetadata, cherry: { replayRouteId: sourceRoute } }
    }
    const modelId = 'fixture'
    const scope = {
      replayRouteId: 'fixture-route',
      request: { contextOwner: sourceRoute ? undefined : 'caller', messages: history },
      model: makeModel({ apiModelId: modelId }),
      endpointType:
        providerId === 'anthropic' ? ENDPOINT_TYPE.ANTHROPIC_MESSAGES : ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      sdkConfig: { providerId, modelId }
    } as RequestScope
    const middlewares: LanguageModelMiddleware[] = []
    const features = INTERNAL_FEATURES.filter((feature) => feature.name === 'conversation-state-replay')
    for (const plugin of collectFromFeatures(scope, features).modelAdapters) {
      await plugin.configureContext?.({ middlewares } as AiRequestContext)
    }

    const messages = await toModelMessages(history, undefined, undefined, undefined, {
      preserveSignedGeminiWhitespace: true
    })
    const { body } = await captureWithFetch((fetch) => {
      const options = { baseURL: 'https://fixture.invalid', apiKey: 'test', fetch }
      const model = {
        google: () => createGoogleGenerativeAI(options)(modelId),
        anthropic: () => createAnthropic(options)(modelId),
        'google-vertex-maas': () =>
          createVertexMaas({
            ...options,
            googleAuthOptions: {
              authClient: { getAccessToken: async () => ({ token: 'fixture-token' }) } as NonNullable<
                NonNullable<Parameters<typeof createVertexMaas>[0]>['googleAuthOptions']
              >['authClient']
            }
          })(modelId)
      }[providerId]
      return generateText({
        model: wrapLanguageModel({ model: model(), middleware: middlewares }),
        messages,
        maxRetries: 0
      })
    })

    if (providerId === 'google') {
      const parts = replaysSignature ? [signed, answer] : [answer]
      expect(body).toMatchObject({ contents: [{}, { role: 'model', parts }, {}] })
    } else {
      const content = providerId === 'anthropic' ? [{ type: 'text', text: answer.text }] : answer.text
      expect(body).toMatchObject({ messages: [{}, { role: 'assistant', content }, {}] })
    }
  }
)

const unsignedPreview = { inlineData: { mimeType: 'image/png', data: 'BwgJ' }, thought: true }
const referencedImage = {
  fileData: { mimeType: 'image/png', fileUri: 'gs://bucket/actual/../img.png' },
  thought: true,
  thoughtSignature: 'c2ln'
}
const thoughtImage = {
  inlineData: { mimeType: 'image/png', data: 'AQID' },
  thought: true,
  thoughtSignature: 'c2lnLXByZXZpZXc='
}
const generatedImage = {
  inlineData: { mimeType: 'image/png', data: 'BAUG' },
  thoughtSignature: 'c2lnLWZpbmFs'
}

it.each([
  { sourceRoute: undefined, replaysMetadata: true },
  { sourceRoute: 'fixture-route', replaysMetadata: true },
  { sourceRoute: 'other-route', replaysMetadata: false }
] as const)(
  'replays image thought and thoughtSignature only on compatible Gemini routes (source $sourceRoute)',
  async ({ sourceRoute, replaysMetadata }) => {
    const history = new GeminiMessageConverter().toUIMessages({
      contents: [
        { role: 'user', parts: [{ text: 'Draw a red apple.' }] },
        { role: 'model', parts: [unsignedPreview, thoughtImage, generatedImage, referencedImage] },
        { role: 'user', parts: [{ text: 'Make it green.' }] }
      ]
    })
    if (sourceRoute) {
      for (const part of history[1]?.parts ?? []) {
        if (part.type === 'file' && part.providerMetadata?.google?.thoughtSignature) {
          part.providerMetadata = { ...part.providerMetadata, cherry: { replayRouteId: sourceRoute } }
        }
      }
    }
    const modelId = 'fixture'
    const scope = {
      replayRouteId: 'fixture-route',
      request: { contextOwner: sourceRoute ? undefined : 'caller', messages: history },
      model: makeModel({ apiModelId: modelId }),
      endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      sdkConfig: { providerId: 'google', modelId }
    } as RequestScope
    const middlewares: LanguageModelMiddleware[] = []
    const features = INTERNAL_FEATURES.filter((feature) => feature.name === 'conversation-state-replay')
    for (const plugin of collectFromFeatures(scope, features).modelAdapters) {
      await plugin.configureContext?.({ middlewares } as AiRequestContext)
    }

    const messages = await toModelMessages(history)
    const { body } = await captureWithFetch((fetch) =>
      generateText({
        model: wrapLanguageModel({
          model: createGoogleGenerativeAI({ baseURL: 'https://fixture.invalid', apiKey: 'test', fetch })(modelId),
          middleware: middlewares
        }),
        messages,
        maxRetries: 0
      })
    )

    const expectedParts = replaysMetadata
      ? [unsignedPreview, thoughtImage, generatedImage, referencedImage]
      : [
          { inlineData: unsignedPreview.inlineData },
          { inlineData: thoughtImage.inlineData },
          { inlineData: generatedImage.inlineData },
          { fileData: referencedImage.fileData }
        ]
    expect(body).toMatchObject({ contents: [{}, { role: 'model', parts: expectedParts }, {}] })
    if (!replaysMetadata) {
      const modelParts = (body as { contents: Array<{ parts: Array<Record<string, unknown>> }> }).contents[1].parts
      for (const part of modelParts) {
        expect(part).not.toHaveProperty('thoughtSignature')
        expect(part).not.toHaveProperty('thought')
      }
    }
  }
)

it.each(['fixture-route', 'other-route'])(
  'binds unsigned Gemini previews to their source route when replaying on %s',
  async (route) => {
    const modelId = 'gemini-3-pro-image-preview'
    const preview = { inlineData: thoughtImage.inlineData, thought: true }
    async function modelFor(replayRouteId: string, fetch: typeof globalThis.fetch) {
      const scope = {
        replayRouteId,
        request: {},
        model: makeModel({ apiModelId: modelId }),
        endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
        sdkConfig: { providerId: 'google', modelId }
      } as RequestScope
      const middlewares: LanguageModelMiddleware[] = []
      const features = INTERNAL_FEATURES.filter((feature) => feature.name === 'conversation-state-replay')
      for (const plugin of collectFromFeatures(scope, features).modelAdapters) {
        await plugin.configureContext?.({ middlewares } as AiRequestContext)
      }
      return wrapLanguageModel({
        model: createGoogleGenerativeAI({ apiKey: 'test', fetch })(modelId),
        middleware: middlewares
      })
    }
    const first = await generateText({
      model: await modelFor('fixture-route', async () =>
        Response.json({
          candidates: [{ content: { role: 'model', parts: [preview, generatedImage] }, finishReason: 'STOP' }]
        })
      ),
      prompt: 'Draw.',
      maxRetries: 0
    })
    const { body } = await captureWithFetch(async (fetch) =>
      generateText({
        model: await modelFor(route, fetch),
        messages: [
          { role: 'user', content: 'Draw.' },
          ...first.response.messages,
          { role: 'user', content: 'Continue.' }
        ],
        maxRetries: 0
      })
    )
    const parts = (body as { contents: Array<{ parts: unknown[] }> }).contents[1].parts
    expect(parts).toEqual(
      route === 'fixture-route'
        ? [preview, generatedImage]
        : [{ inlineData: preview.inlineData }, { inlineData: generatedImage.inlineData }]
    )
  }
)
