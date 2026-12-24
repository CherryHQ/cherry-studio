import path from 'node:path'

import type { EngineDefinition } from '../types'

export default {
  artifacts: (projector, video) => (projector && video ? ['llama-server', 'ffmpeg'] : ['llama-server']),
  prepare: ({ bundle, modelDir, request, entryPath }) => {
    const { projector } = bundle.runtime
    return {
      ...request,
      engine: 'llama-server',
      executable: entryPath('llama-server'),
      ...(projector && { projector: path.join(modelDir, projector), ffmpegDir: path.dirname(entryPath('ffmpeg')) })
    }
  }
} satisfies EngineDefinition
