import { startInterruptibleAimockServer } from '../../../helpers/ai/aimockServer'

export async function startClaudeStreamFailureServer(
  prompt: string,
  partialText: string,
  recoveryPrompt: string,
  recoveryText: string
) {
  const modelId = 'regression-claude-stream'
  const path = '/v1/messages'
  const server = await startInterruptibleAimockServer([
    {
      match: { model: modelId, userMessage: prompt, predicate: ({ stream }) => stream === true },
      response: { content: partialText + 'This continuation must never reach the client.' },
      chunkSize: partialText.length,
      // Hold the next delta until Playwright has seen the first one and cuts the connection.
      recordedTimings: { ttftMs: 0, interChunkDelaysMs: [0, 0, 60_000], totalDurationMs: 60_000 }
    },
    {
      match: { model: modelId, userMessage: recoveryPrompt, predicate: ({ stream }) => stream === true },
      response: { content: recoveryText }
    }
  ])

  return {
    baseUrl: server.baseUrl,
    modelId,
    disconnect: () => server.disconnectFirst(path),
    getRequests: () => server.journal.getAll(),
    close: () => server.close()
  }
}
