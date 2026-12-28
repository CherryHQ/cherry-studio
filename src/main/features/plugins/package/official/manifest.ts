import { Ajv2020, type ErrorObject } from 'ajv/dist/2020'
import { visit } from 'jsonc-parser'
import semver from 'semver'

import {
  communityFieldsSchema,
  extensionSchema,
  manifestRootSchema,
  namespace,
  type OfficialExtension,
  type OfficialFields,
  officialFieldsSchema,
  workerExtensionId,
  workerExtensionSchema
} from './contracts'

const ajv = new Ajv2020({ ownProperties: true, strictRequired: false })
const validateOfficialRoot = ajv.compile(manifestRootSchema())
const validateCommunityRoot = ajv.compile(manifestRootSchema(true))
const validateCommunity = ajv.compile<OfficialFields>(communityFieldsSchema)
const validateFields = ajv.compile<OfficialFields>(officialFieldsSchema)
const validateExtension = ajv.compile<OfficialExtension>(extensionSchema)
const validateWorkerExtension = ajv.compile<OfficialExtension>(workerExtensionSchema)
const extensionPath = `/extensions/${namespace}`

// semver compares numeric prerelease identifiers as Numbers, even when parsed as strings.
export function isReleaseVersion(version: string) {
  if (semver.valid(version) !== version) return false
  return !semver.prerelease(version)?.some((part) => /^\d+$/.test(String(part)) && !Number.isSafeInteger(Number(part)))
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
  return parseManifest(text, 'official', target)
}

export function parseCommunityManifest(text: string | Uint8Array, target?: PluginTarget) {
  return parseManifest(text, 'community', target)
}

function parseManifest(text: string | Uint8Array, channel: 'official' | 'community', target?: PluginTarget) {
  const validateRoot = channel === 'official' ? validateOfficialRoot : validateCommunityRoot
  const validateIdentity = channel === 'official' ? validateFields : validateCommunity
  const root = readOfficialJson(text, 256 * 1024)
  if (!validateRoot(root)) throw schemaError('root', validateRoot.errors![0])
  if (!validateIdentity(root)) throw schemaError('root', validateIdentity.errors![0])
  const { name, version, extensions } = root
  if (!isReleaseVersion(version))
    throw new ManifestError('root', '/version', 'Expected a canonical version with safe numeric identifiers')
  const extension = extensions[namespace]
  const validate =
    channel === 'official' &&
    extension &&
    typeof extension === 'object' &&
    '$schema' in extension &&
    extension.$schema === workerExtensionId
      ? validateWorkerExtension
      : validateExtension
  if (!validate(extension)) throw schemaError('extension', validate.errors![0])

  for (const engine of ['sdk', 'cherry'] as const) {
    const range = extension.engines[engine]
    const pointer = extensionPath + '/engines/' + engine
    if (!semver.validRange(range)) throw new ManifestError('extension', pointer, 'Invalid version range')
    if (extension.workers && engine === 'sdk' && !semver.subset(range, '^1.1.0'))
      throw new ManifestError('compatibility', pointer, 'Worker entries require a compatible SDK 1.1 range')
    if (target && !semver.satisfies(target[engine], range)) {
      throw new ManifestError('compatibility', pointer, 'Incompatible engine version')
    }
  }
  return { pluginId: name, version, extension }
}
