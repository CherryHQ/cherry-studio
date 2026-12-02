import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { endpointBase } from '../models/catalog'
import type { Candidate } from '../types'

export function writeCrushConfig(directory: string, candidate: Candidate): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const slug = candidate.providerId.replace(/[^a-zA-Z0-9_-]/g, '-')
  const config = {
    $schema: 'https://charm.land/crush.json',
    providers: {
      [slug]: {
        type: 'completions',
        base_url: endpointBase(candidate),
        api_key: candidate.apiKey,
        models: [
          {
            id: candidate.modelId,
            name: candidate.displayName,
            ...(candidate.contextWindow ? { context_window: candidate.contextWindow } : {})
          }
        ]
      }
    },
    models: {
      large: { provider: slug, model: candidate.modelId },
      small: { provider: slug, model: candidate.modelId }
    }
  }
  const file = join(directory, 'crush.json')
  writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 })
  chmodSync(directory, 0o700)
  chmodSync(file, 0o600)
  return file
}

export function generateCrushConfigPath(directory: string): string {
  return join(directory, 'crush.json')
}
