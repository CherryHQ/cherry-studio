import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import semver from 'semver'

import { previewCommunityPackage } from '../../src/main/features/plugins/package/community'
import { maxTarballBytes } from '../../src/main/features/plugins/package/official/archive'
import { readOfficialJson } from '../../src/main/features/plugins/package/official/manifest'
import { readRegularFile } from './package'
import { buildIndex, pluginIdFor, type RecordEntry, recordSchema, resolvePin } from './registry'

function readRecords(root: string) {
  const records = new Map<string, RecordEntry>()
  for (const entry of readdirSync(join(root, 'community'), { withFileTypes: true })) {
    if (entry.name === '.gitkeep') continue
    if (!entry.isFile()) throw new Error('Expected regular registry record')
    const bytes = readRegularFile(join(root, 'community', entry.name), 256 * 1024)
    const record = recordSchema.parse(readOfficialJson(bytes, 256 * 1024))
    const { pluginId } = record.pin
    if (entry.name !== pluginId + '.json') throw new Error('Registry path mismatch')
    records.set(pluginId, record)
  }
  return records
}

const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n'

async function run([operation, root, arg, archive, sdk, cherry]: string[]) {
  const records = readRecords(root)
  if (operation === 'preview') {
    const entry = records.get(arg)
    if (!entry?.listed || !archive || !sdk || !cherry)
      throw new Error('Expected a listed ID, tarball, SDK and host versions')
    const bytes = readRegularFile(archive, maxTarballBytes)
    console.log(json(previewCommunityPackage(arg, entry.pin, bytes, { sdk, cherry })))
    return
  }
  if (operation === 'list') {
    for (const { listed, pin } of records.values()) if (listed) console.log(pin.package)
    return
  }
  if (operation === 'propose') {
    const id = pluginIdFor(arg)
    const current = records.get(id)
    if (current && !current.listed) throw new Error('Unlisted plugins require manual review')
    const pin = await resolvePin(arg)
    if (current && semver.lt(pin.version, current.pin.version)) return
    const next = { listed: true, pin }
    if (isDeepStrictEqual(next, current)) return
    buildIndex(new Map(records).set(id, next), records)
    writeFileSync(join(root, 'community', id + '.json'), json(next))
    console.log(id + '@' + pin.version)
    return
  }
  if (operation === 'check' || operation === 'index') {
    const previous = readRecords(arg)
    const index = buildIndex(records, previous)
    for (const [id, { listed, pin }] of records) {
      if (listed && !isDeepStrictEqual(previous.get(id), records.get(id))) {
        if (!isDeepStrictEqual(await resolvePin(pin.package, pin.version), pin))
          throw new Error('Record does not match npm')
      }
    }
    if (operation === 'index') process.stdout.write(json(index))
    return
  }
  throw new Error('Expected list, propose, check, index or preview')
}

run(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
