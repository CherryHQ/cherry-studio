import { Ajv2020, type ErrorObject } from 'ajv/dist/2020.js'
import { visit } from 'jsonc-parser'
import semver from 'semver'

import { workerEntry } from '@cherrystudio/plugin-sdk/build'

import {
  communityFieldsSchema,
  extensionSchema,
  hostAccessMinSdk,
  namespace,
  type PluginExtension,
  type ManifestFields,
  officialFieldsSchema,
  type RequestedAccess,
  rootSchema,
  workerProtocolV2MinSdk
} from './extension'
import { workerProtocolV2 } from './workerSlots'

const ajv = new Ajv2020({ ownProperties: true, strictRequired: false })
const validateRoot = ajv.compile<{ displayName?: string; description?: string }>(rootSchema)
const validateCommunity = ajv.compile<ManifestFields>(communityFieldsSchema)
const validateFields = ajv.compile<ManifestFields>(officialFieldsSchema)
const validateExtension = ajv.compile<PluginExtension>(extensionSchema)
const extensionPath = `/extensions/${namespace}`

// semver compares numeric prerelease identifiers as Numbers, even when parsed as strings.
export function isReleaseVersion(version: string) {
  if (semver.valid(version) !== version) return false
  return !semver.prerelease(version)?.some((part) => /^\d+$/.test(String(part)) && !Number.isSafeInteger(Number(part)))
}

export function isEngineRange(range: string) {
  if (!semver.validRange(range)) return false
  // A contradictory alternative can hide a higher satisfiable minimum in minVersion(range).
  return minSatisfiableVersion(range) !== null
}

export function minSatisfiableVersion(range: string): semver.SemVer | null {
  if (!semver.validRange(range)) return null
  let lowest: semver.SemVer | null = null
  for (const clause of range.split('||')) {
    const candidate = semver.minVersion(clause)
    if (candidate && (!lowest || semver.lt(candidate, lowest))) lowest = candidate
  }
  return lowest
}

export function requiredSdkVersion(extension: Pick<PluginExtension, 'hostAccess' | 'workers'>): {
  version: string
  capabilities: RequestedAccess[]
  features: string[]
} {
  let highest = '1.0.0'
  let capabilities: RequestedAccess[] = []
  let features: string[] = []
  for (const access of extension.hostAccess) {
    const required = hostAccessMinSdk[access]
    if (semver.gt(required, highest)) {
      highest = required
      capabilities = [access]
      features = [access]
    } else if (required === highest && required !== '1.0.0') {
      capabilities.push(access)
      features.push(access)
    }
  }
  if (extension.workers?.protocol === workerProtocolV2) {
    if (semver.gt(workerProtocolV2MinSdk, highest)) {
      highest = workerProtocolV2MinSdk
      capabilities = []
      features = ['workers.protocol = 2']
    } else if (workerProtocolV2MinSdk === highest) {
      features.push('workers.protocol = 2')
    }
  }
  return { version: highest, capabilities, features }
}

/** Reject manifests whose engines.sdk allows hosts older than their requested capabilities or features. */
export function assertCapabilityEngines(extension: Pick<PluginExtension, 'engines' | 'hostAccess' | 'workers'>) {
  const { version, capabilities, features } = requiredSdkVersion(extension)
  if (version === '1.0.0') return
  const floor = minSatisfiableVersion(extension.engines.sdk)
  if (!floor || semver.lt(floor, version)) {
    const subject =
      capabilities.length === features.length ? `hostAccess: ${capabilities.join(', ')}` : features.join(', ')
    throw new ManifestError(
      'compatibility',
      extensionPath + '/engines/sdk',
      `engines.sdk must require at least ${version} for ${subject}`
    )
  }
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
  return parseManifest(text, validateFields, target)
}

export function parseCommunityManifest(text: string | Uint8Array, target?: PluginTarget) {
  return parseManifest(text, validateCommunity, target)
}

function parseManifest(text: string | Uint8Array, validateIdentity: typeof validateFields, target?: PluginTarget) {
  const root = readOfficialJson(text, 256 * 1024)
  if (!validateRoot(root)) throw schemaError('root', validateRoot.errors![0])
  if (!validateIdentity(root)) throw schemaError('root', validateIdentity.errors![0])
  const { name, version, extensions } = root
  if (!isReleaseVersion(version))
    throw new ManifestError('root', '/version', 'Expected a canonical version with safe numeric identifiers')
  const extension = extensions[namespace]
  if (!validateExtension(extension)) throw schemaError('extension', validateExtension.errors![0])
  if (extension.workers?.protocol === workerProtocolV2) {
    const seen = new Set<string>()
    for (const [index, view] of extension.workers.views.entries()) {
      const expected = workerEntry(view.id)
      if (view.entry !== expected) {
        throw new ManifestError('extension', `${extensionPath}/workers/views/${index}/entry`, `Expected ${expected}`)
      }
      const folded = view.id.toLowerCase()
      if (seen.has(folded)) {
        throw new ManifestError('extension', `${extensionPath}/workers/views/${index}/id`, 'Duplicate Worker view id')
      }
      seen.add(folded)
    }
  }

  for (const engine of ['sdk', 'cherry'] as const) {
    const range = extension.engines[engine]
    const pointer = extensionPath + '/engines/' + engine
    if (!isEngineRange(range)) throw new ManifestError('extension', pointer, 'Invalid version range')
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
