import path from 'node:path'

import { expect, it } from 'vitest'

import { AbsoluteFilePathSchema } from '@shared/types/file'

import { ensureDir } from '../fs'

it.runIf(process.platform === 'win32')(
  'accepts a native Windows volume root',
  { tags: ['native/windows'] },
  async () => {
    const root = AbsoluteFilePathSchema.parse(path.parse(process.cwd()).root)
    await expect(ensureDir(root)).resolves.toBeUndefined()
  }
)
