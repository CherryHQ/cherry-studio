# Shared AI / `@copilotkit/aimock` test helpers

Two-layer harness for real-HTTP AI protocol integration tests and Playwright E2E fixtures.

| File | Layer | Consumers |
| --- | --- | --- |
| [`aimockServer.ts`](aimockServer.ts) | Pure Node HTTP wrapper over `@copilotkit/aimock` (no Vitest or Electron imports) | Vitest integration tests & Playwright E2E fixtures |
| [`setupAiPipeline.ts`](setupAiPipeline.ts) | Vitest lifecycle harness (mirrors `@test-helpers/db`'s `setupTestDatabase()`) | Main-process AI pipeline & gateway integration tests |

## Cherry model behavior

For each affected model path, drive the production Cherry entry point with a concrete input. Use the shared helper to simulate the upstream provider over loopback HTTP. Check the relevant outbound request and the result the Cherry caller receives, including applicable failure and recovery cases. For example, after a rejected role, verify the corrected retry and the text delivered through the gateway stream. A successful HTTP status or AI SDK result alone cannot detect a broken Cherry stream conversion.

Choose the consumer that owns the behavior, such as `AiService`, the gateway response, an Agent event stream, or persisted message state. If the change affects a later consumer, continue through that consumer. The helper's `generate` and `stream` methods exercise the lower pipeline. Use `ai.baseUrl` in the provider configuration to drive a higher-level entry point, as in the [developer role tests](../../../src/main/ai/runtime/aiSdk/retry/__tests__/developerRoleFallback.aimock.integration.test.ts).

## Vitest integration tests (`@test-helpers/ai`)

Call `setupAiPipeline()` once inside a `describe` block. It starts an isolated loopback `LLMock` server, clears fixtures and journals between tests, restores Electron's stubbed `net.fetch` to Node's real `globalThis.fetch`, and spies on `providerService.resolveApiKey` so test files need zero `vi.mock(...)` glue.

```ts
import { setupAiPipeline } from '@test-helpers/ai'
import { describe, expect, it } from 'vitest'

describe('my protocol test', () => {
  const ai = setupAiPipeline()

  it('streams through resolveProviderAiSdkConfig -> Agent -> pipeStreamLoop', async () => {
    ai.onResponses('test-model', [
      { type: 'response.created', response: { id: 'resp_1' } },
      { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'Hello' },
      { type: 'response.completed', response: { usage: { input_tokens: 4, output_tokens: 2 } } }
    ])

    const run = await ai.stream({ modelId: 'test-model' })
    expect(run.error).toBeUndefined()
    expect(run.text).toBe('Hello')
  })
})
```

- Pass `setupAiPipeline({ wireTap: true })` to inspect exact request wire bytes, paths, HTTP statuses, and parsed JSON bodies via `ai.wireRequests`.
- Pass a function as `wireTap` to inspect the original JSON body and path before aimock normalizes the request. Return a `Response` to simulate a provider rejection or `undefined` to forward the request. Both paths appear in `ai.wireRequests`.
- Use `ai.onRawSse(...)` / `ai.onRawJson(...)` with `{ raw: true }` when testing malformed SSE framing that `aimock`'s standard wire serializer cannot emit (e.g., missing JSON `type` with SSE `event:` header, empty `data:` lines, or flat `{ code, message }` payloads).
- Use `ai.gatewayResponses(...)` to exercise `OpenAiResponsesMessageConverter -> resolveProviderAiSdkConfig -> Agent.stream -> AiSdkToOpenAiResponsesSse` end-to-end against `aimock`.

## Playwright E2E fixtures

Import `startAimockServer` or `startInterruptibleAimockServer` directly from `tests/helpers/ai/aimockServer` (no Vitest or Electron dependency). Always call `await server.close()` in `finally`.
