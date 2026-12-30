import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020'
import { visit } from 'jsonc-parser'
import semver from 'semver'

import {
  type CommunityExtension,
  communityExtensionSchema,
  communityFieldsSchema,
  extensionSchema,
  namespace,
  type OfficialExtension,
  type OfficialFields,
  officialFieldsSchema,
  rootSchema
} from './contracts'

const ajv = new Ajv2020({ ownProperties: true, strictRequired: false })
const validateRoot = ajv.compile<{ displayName?: string; description?: string }>(rootSchema)
const validateCommunity = ajv.compile<OfficialFields>(communityFieldsSchema)
const validateFields = ajv.compile<OfficialFields>(officialFieldsSchema)
const validateExtension = ajv.compile<OfficialExtension>(extensionSchema)
const validateCommunityExtension = ajv.compile<CommunityExtension>(communityExtensionSchema)
const extensionPath = `/extensions/${namespace}`

// semver compares numeric prerelease identifiers as Numbers, even when parsed as strings.
export function isReleaseVersion(version: string) {
  if (semver.valid(version) !== version) return false
  return !semver.prerelease(version)?.some((part) => /^\d+$/.test(String(part)) && !Number.isSafeInteger(Number(part)))
}

export function isEngineRange(range: string) {
  if (!semver.validRange(range)) return false
  // A contradictory alternative can hide a higher satisfiable minimum in minVersion(range).
  return range.split('||').some((clause) => semver.minVersion(clause) !== null)
}

export class ManifestError extends Error {
  readonly stage: 'json' | 'root' | 'extension' | 'compatibility'
  readonly pointer: string

  constructor(stage: ManifestError['stage'], pointer: string, reason: string) {
    super(`${stage} at ${pointer || '<root>'}: ${reason}`)
    this.stage = stage
    this.pointer = pointer
  }
}

function pointer(parts: PropertyKey[]): string {
  return parts.map((part) => '/' + String(part).replaceAll('~', '~0').replaceAll('/', '~1')).join('')
}

function schemaError(stage: 'root' | 'extension', error: ErrorObject): ManifestError {
  const key = error.params.missingProperty ?? error.params.additionalProperty ?? error.propertyName
  const path = (stage === 'extension' ? extensionPath : '') + error.instancePath
  return new ManifestError(stage, key === undefined ? path : path + pointer([key]), error.message ?? error.keyword)
}

export function readOfficialJson(input: string | Uint8Array, limit: number): unknown {
  if (Buffer.byteLength(input) > limit) throw new ManifestError('json', '', `JSON exceeds ${limit / 1024} KiB`)
  let text: string
  try {
    text = typeof input === 'string' ? input : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input)
  } catch {
    throw new ManifestError('json', '', 'Invalid UTF-8')
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new ManifestError('json', '', 'Invalid JSON')
  }

  // JSON.parse silently keeps the last occurrence, including escaped spellings of a key.
  const objects: Set<string>[] = []
  visit(text, {
    onObjectBegin(_offset, _length, _line, _column, path) {
      if (path().length > 64) throw new ManifestError('json', '', 'Excessive nesting')
      objects.push(new Set())
    },
    onArrayBegin(_offset, _length, _line, _column, path) {
      if (path().length > 64) throw new ManifestError('json', '', 'Excessive nesting')
    },
    onObjectProperty(key, _offset, _length, _line, _column, path) {
      const keys = objects[objects.length - 1]
      if (keys.has(key)) throw new ManifestError('json', pointer([...path(), key]), 'Duplicate key')
      keys.add(key)
    },
    onObjectEnd() {
      objects.pop()
    }
  })
  return value
}

export interface PluginTarget {
  sdk: string
  cherry: string
}

/** Parse untrusted data only. This cannot authorize a publisher or load a module. */
export function parseOfficialManifest(text: string | Uint8Array, target?: PluginTarget) {
  return parseManifest(text, validateFields, validateExtension, isEngineRange, target)
}

export function parseCommunityManifest(text: string | Uint8Array, target?: PluginTarget) {
  return parseManifest(
    text,
    validateCommunity,
    validateCommunityExtension,
    (range) => !!semver.validRange(range),
    target
  )
}

function parseManifest<E extends { engines: PluginTarget }>(
  text: string | Uint8Array,
  validateIdentity: typeof validateFields,
  validate: ValidateFunction<E>,
  validRange: (range: string) => boolean,
  target?: PluginTarget
) {
  const root = readOfficialJson(text, 256 * 1024)
  if (!validateRoot(root)) throw schemaError('root', validateRoot.errors![0])
  if (!validateIdentity(root)) throw schemaError('root', validateIdentity.errors![0])
  const { name, version, extensions } = root
  if (!isReleaseVersion(version))
    throw new ManifestError('root', '/version', 'Expected a canonical version with safe numeric identifiers')
  const extension = extensions[namespace]
  if (!validate(extension)) throw schemaError('extension', validate.errors![0])

  for (const engine of ['sdk', 'cherry'] as const) {
    const range = extension.engines[engine]
    const pointer = extensionPath + '/engines/' + engine
    if (!validRange(range)) throw new ManifestError('extension', pointer, 'Invalid version range')
  }
  for (const engine of ['sdk', 'cherry'] as const) {
    const range = extension.engines[engine]
    if (target && !semver.satisfies(target[engine], range)) {
      throw new ManifestError('compatibility', extensionPath + '/engines/' + engine, 'Incompatible engine version')
    }
  }
  return {
    pluginId: name,
    version,
    extension,
    displayName: root.displayName?.trim(),
    description: root.description?.trim()
  }
}
