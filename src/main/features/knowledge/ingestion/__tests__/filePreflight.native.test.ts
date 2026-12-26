import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { preflightKnowledgeFile } from '../filePreflight'

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'knowledge-preflight-'))
})
afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

// POSIX-only: on Windows the literal backslash is a path separator, so
// `join(directory, 'report\\.md')` points inside a nonexistent subdirectory.
describe.skipIf(process.platform === 'win32')('knowledge file admission on POSIX', { tags: ['native/macos'] }, () => {
  it('admits a POSIX basename with a literal backslash like the runtime', async () => {
    // On macOS/Linux `report\\.md` is one basename: path.extname returns `.md`,
    // so reader selection admits it; review must not split on the backslash and
    // reject it as unsupported_format.
    const path = join(directory, 'report\\.md')
    await writeFile(path, '# notes')
    expect(await preflightKnowledgeFile(path)).toMatchObject({ reason: 'ok', processor: 'text' })
  })
})
