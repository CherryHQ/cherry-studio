#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const VALID_BUNDLE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/
const VALID_SHA256_RE = /^[a-f0-9]{64}$/
const VALID_CAPABILITIES = new Set(['llm', 'embedding', 'ocr', 'asr', 'tts'])
const VALID_FITS = new Set(['recommended', 'runnable', 'not_recommended', 'unverified'])
const VALID_SOURCES = new Set(['huggingface', 'hf-mirror', 'modelscope'])
const BUILTIN_BUNDLE_IDS = new Set([
  'lfm2.5-1.2b-q4_k_m',
  'qwen3.5-4b-q4_k_m',
  'qwen3.5-4b-q4_0',
  'gemma-4-e4b-it-q4_0',
  'qwen3.5-9b-q4_k_m',
  'qwen3.5-9b-q4_0',
  'gpt-oss-20b-mxfp4',
  'qwen3.6-35b-a3b-iq4_xs',
  'qwen3.8-flash-next-iq4_nl',
  'qwen3-embedding-0.6b',
  'pp-ocrv6-medium',
  'funasr-nano-int8',
  'kokoro-multi-lang-v1.1',
  'qwen3-asr-1.7b-8bit',
  'qwen3-tts-0.6b-customvoice-8bit'
])

function isSafeRelativeFilePath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.startsWith('/') || relPath.includes('\\')) return false
  return !relPath.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
}

function isValidRegex(pattern) {
  if (typeof pattern !== 'string' || !pattern) return false
  try {
    new RegExp(pattern, 'i')
    return true
  } catch {
    return false
  }
}

export function validateLocalModelCloudCatalog(payload) {
  const errors = []

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return ['Catalog root must be a JSON object']
  }

  if (typeof payload.version !== 'string' || !payload.version.trim()) {
    errors.push('Top-level "version" must be a non-empty string')
  }

  if (!Array.isArray(payload.models) || payload.models.length === 0) {
    errors.push('Top-level "models" must be a non-empty array')
    return errors
  }

  const modelIds = new Set()
  payload.models.forEach((model, index) => {
    const label = `models[${index}]`
    if (!model || typeof model !== 'object' || Array.isArray(model)) {
      errors.push(`${label} must be an object`)
      return
    }
    if (typeof model.id !== 'string' || !VALID_BUNDLE_ID_RE.test(model.id) || model.id.includes('..')) {
      errors.push(`${label}.id (${String(model.id)}) must be a valid bundle slug`)
    } else if (modelIds.has(model.id)) {
      errors.push(`${label}.id (${model.id}) is duplicated`)
    } else {
      modelIds.add(model.id)
    }

    if (model.capability !== undefined && !VALID_CAPABILITIES.has(model.capability)) {
      errors.push(`${label}.capability (${String(model.capability)}) is invalid`)
    }
    const isBuiltinModel = typeof model.id === 'string' && BUILTIN_BUNDLE_IDS.has(model.id)
    if (!isBuiltinModel && model.capability !== 'llm') {
      errors.push(`${label}.capability must be "llm" for non-builtin dynamic model (${String(model.id)})`)
    }

    if (model.fit !== undefined && model.fit !== null && !VALID_FITS.has(model.fit)) {
      errors.push(`${label}.fit (${String(model.fit)}) is invalid`)
    }

    if (model.files !== undefined) {
      if (!Array.isArray(model.files) || model.files.length === 0) {
        errors.push(`${label}.files must be a non-empty array when provided`)
      } else {
        const seenRelPaths = new Set()
        model.files.forEach((file, fileIdx) => {
          const fileLabel = `${label}.files[${fileIdx}]`
          if (!isSafeRelativeFilePath(file?.relPath)) {
            errors.push(`${fileLabel}.relPath (${String(file?.relPath)}) is unsafe or empty`)
          } else {
            const relKey = file.relPath.toLowerCase()
            if (seenRelPaths.has(relKey)) {
              errors.push(`${fileLabel}.relPath (${file.relPath}) duplicates another file destination`)
            } else {
              seenRelPaths.add(relKey)
            }
          }
          if (typeof file?.sha256 !== 'string' || !VALID_SHA256_RE.test(file.sha256)) {
            errors.push(`${fileLabel}.sha256 must be a lowercase 64-char hex digest`)
          }
          if (typeof file?.sizeBytes !== 'number' || !Number.isFinite(file.sizeBytes) || file.sizeBytes <= 0) {
            errors.push(`${fileLabel}.sizeBytes must be a positive finite number`)
          }
          const hasSources = Array.isArray(file?.sources) && file.sources.length > 0
          const hasLegacySource =
            isBuiltinModel &&
            ((typeof file?.repo === 'string' && file.repo.trim().length > 0) ||
              (file?.urls && typeof file.urls === 'object' && Object.keys(file.urls).length > 0))
          if (!hasSources && !hasLegacySource) {
            errors.push(`${fileLabel}.sources must be a non-empty array`)
          } else if (Array.isArray(file?.sources)) {
            file.sources.forEach((src, srcIdx) => {
              const srcLabel = `${fileLabel}.sources[${srcIdx}]`
              if (!VALID_SOURCES.has(src?.source)) {
                errors.push(`${srcLabel}.source (${String(src?.source)}) is unsupported`)
              }
              if (typeof src?.repo !== 'string' || !src.repo.trim()) {
                errors.push(`${srcLabel}.repo must be a non-empty string`)
              }
            })
          }
        })
      }
    } else if (typeof model.id === 'string' && !BUILTIN_BUNDLE_IDS.has(model.id)) {
      errors.push(`${label}.files must be provided for non-builtin dynamic model (${model.id})`)
    }
  })

  if (payload.officialProfiles !== undefined) {
    if (!Array.isArray(payload.officialProfiles)) {
      errors.push('Top-level "officialProfiles" must be an array when present')
    } else {
      const profileIds = new Set()
      payload.officialProfiles.forEach((profile, index) => {
        const label = `officialProfiles[${index}]`
        if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
          errors.push(`${label} must be an object`)
          return
        }
        if (typeof profile.profileId !== 'string' || !profile.profileId.trim()) {
          errors.push(`${label}.profileId must be a non-empty string`)
        } else if (profileIds.has(profile.profileId)) {
          errors.push(`${label}.profileId (${profile.profileId}) is duplicated`)
        } else {
          profileIds.add(profile.profileId)
        }

        const match = profile.match
        if (!match || typeof match !== 'object' || Array.isArray(match)) {
          errors.push(`${label}.match must be an object`)
        } else {
          if (match.cpuPattern !== undefined && !isValidRegex(match.cpuPattern)) {
            errors.push(`${label}.match.cpuPattern (${String(match.cpuPattern)}) is not a valid regex`)
          }
          if (match.gpuPattern !== undefined && !isValidRegex(match.gpuPattern)) {
            errors.push(`${label}.match.gpuPattern (${String(match.gpuPattern)}) is not a valid regex`)
          }
          for (const key of ['minRamGB', 'maxRamGB', 'minVramGB', 'maxVramGB']) {
            if (
              match[key] !== undefined &&
              (typeof match[key] !== 'number' || !Number.isFinite(match[key]) || match[key] < 0)
            ) {
              errors.push(`${label}.match.${key} must be a non-negative finite number`)
            }
          }
          if (
            typeof match.minRamGB === 'number' &&
            typeof match.maxRamGB === 'number' &&
            match.minRamGB > match.maxRamGB
          ) {
            errors.push(`${label}.match.minRamGB (${match.minRamGB}) exceeds maxRamGB (${match.maxRamGB})`)
          }
          if (
            typeof match.minVramGB === 'number' &&
            typeof match.maxVramGB === 'number' &&
            match.minVramGB > match.maxVramGB
          ) {
            errors.push(`${label}.match.minVramGB (${match.minVramGB}) exceeds maxVramGB (${match.maxVramGB})`)
          }
        }

        if (!Array.isArray(profile.models)) {
          errors.push(`${label}.models must be an array`)
        } else {
          profile.models.forEach((entry, modelIdx) => {
            const entryLabel = `${label}.models[${modelIdx}]`
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
              errors.push(`${entryLabel} must be an object`)
              return
            }
            if (typeof entry.id !== 'string' || !modelIds.has(entry.id)) {
              errors.push(`${entryLabel}.id (${String(entry?.id)}) does not exist in top-level models`)
            }
            if (entry.fit !== undefined && !VALID_FITS.has(entry.fit)) {
              errors.push(`${entryLabel}.fit (${String(entry.fit)}) is invalid`)
            }
            if (
              entry.priority !== undefined &&
              (typeof entry.priority !== 'number' || !Number.isFinite(entry.priority))
            ) {
              errors.push(`${entryLabel}.priority must be a finite number`)
            }
            if (entry.contextSize !== undefined && (!Number.isInteger(entry.contextSize) || entry.contextSize <= 0)) {
              errors.push(`${entryLabel}.contextSize must be a positive integer`)
            }
          })
        }
      })
    }
  }

  return errors
}

function main() {
  const inputPath = path.resolve(process.argv[2] || 'src/main/ai/localModel/catalog/cloudCatalog.json')
  const payload = JSON.parse(readFileSync(inputPath, 'utf8'))
  const errors = validateLocalModelCloudCatalog(payload)
  if (errors.length > 0) {
    console.error(`Validation failed for ${inputPath}:`)
    for (const err of errors) {
      console.error(`  - ${err}`)
    }
    process.exit(1)
  }
  const profileCount = Array.isArray(payload.officialProfiles) ? payload.officialProfiles.length : 0
  console.log(
    `Validated ${inputPath}: version=${payload.version}, models=${payload.models.length}, officialProfiles=${profileCount}`
  )
}

if (
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith('validateLocalModelCloudCatalog.mjs')
) {
  main()
}
