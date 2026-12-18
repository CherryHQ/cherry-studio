import { Ajv2020, type ErrorObject } from 'ajv/dist/2020'
import { visit } from 'jsonc-parser'
import semver from 'semver'

import {
  extensionSchema,
  namespace,
  type OfficialExtension,
  type OfficialFields,
  officialFieldsSchema,
  rootSchema
} from './contracts'

const ajv = new Ajv2020({ ownProperties: true, strictRequired: false })
const validateRoot = ajv.compile(rootSchema)
const validateFields = ajv.compile<OfficialFields>(officialFieldsSchema)
const validateExtension = ajv.compile<OfficialExtension>(extensionSchema)
const extensionPath = `/extensions/${namespace}`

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
  contracts: ReadonlyMap<string, string>
}

/** Parse untrusted data only. This cannot authorize a publisher or load a module. */
export function parseOfficialManifest(text: string | Uint8Array, target?: PluginTarget) {
  const root = readOfficialJson(text, 256 * 1024)
  if (!validateRoot(root)) throw schemaError('root', validateRoot.errors![0])
  if (!validateFields(root)) throw schemaError('root', validateFields.errors![0])
  const { name, version, extensions } = root
  if (semver.valid(version) !== version) throw new ManifestError('root', '/version', 'Expected a canonical version')
  const extension = extensions[namespace]
  if (!validateExtension(extension)) throw schemaError('extension', validateExtension.errors![0])

  function checkRange(path: string, range: string, installed?: string) {
    if (!semver.validRange(range)) throw new ManifestError('extension', extensionPath + path, 'Invalid version range')
    if (target && (!installed || !semver.satisfies(installed, range))) {
      throw new ManifestError('compatibility', extensionPath + path, 'Missing or incompatible host contract')
    }
  }
  for (const engine of ['sdk', 'cherry'] as const) {
    checkRange('/engines/' + engine, extension.engines[engine], target?.[engine])
  }
  for (const [id, range] of Object.entries(extension.contracts ?? {})) {
    checkRange('/contracts/' + id, range, target?.contracts.get(id))
  }
  return { pluginId: name, version, extension }
}
