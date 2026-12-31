import * as z from 'zod'

import { maxTarballBytes } from '@cherrystudio/agent-plugin-format/archive'
import { communityPin } from '@cherrystudio/agent-plugin-format/community'
import { isReleaseVersion, readOfficialJson } from '@cherrystudio/agent-plugin-format/manifest'

export const registry = 'https://registry.npmjs.org/'

function request(path: string) {
  return fetch(registry + path, { redirect: 'error', signal: AbortSignal.timeout(30_000) })
}

async function contents(response: Response, max: number) {
  if (!response.ok || !response.body) throw new Error(`npm download failed: ${response.status}`)
  const chunks: Uint8Array[] = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.length
    if (length > max) throw new Error('npm response exceeds size limit')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

const identity = z.object({
  name: z.string(),
  version: z.string().refine(isReleaseVersion),
  dist: z.object({ integrity: communityPin.shape.integrity })
})

export async function npmVersion(name: string, version: string) {
  if (version !== 'latest' && !isReleaseVersion(version)) throw new Error('Expected exact npm version')
  const response = await request(name.replace('/', '%2f') + '/' + version)
  if (response.status === 404) return
  const limit = 1024 * 1024
  const info = identity.parse(readOfficialJson(await contents(response, limit), limit))
  if (info.name !== name || (version !== 'latest' && info.version !== version))
    throw new Error('Unexpected npm version or name')
  return info
}

/** The registry inspects its own download. Ignore tarball URLs supplied by a submitter or metadata. */
export async function downloadVersion({ name, version }: z.infer<typeof identity>) {
  const response = await request(name + '/-/' + name.split('/')[1] + '-' + version + '.tgz')
  return contents(response, maxTarballBytes)
}
