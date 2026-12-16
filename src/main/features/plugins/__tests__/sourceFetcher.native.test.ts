import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { it, vi } from 'vitest'

import { expectGitHttpCancellation } from './gitCancellation'

it.skipIf(process.platform === 'win32')(
  'disconnects the Git HTTP grandchild when a fetch is cancelled',
  { tags: ['native/macos'] },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-source-fetcher-test-'))
    try {
      // Some Git versions signal their direct helper. The shell keeps the real transport one level deeper.
      const helper = path.join(tempRoot, 'git-remote-http')
      fs.writeFileSync(helper, '#!/bin/sh\n"$REAL_GIT_EXEC_PATH/git-remote-http" "$@"\nexit $?\n', { mode: 0o755 })
      await expectGitHttpCancellation(tempRoot, {
        GIT_EXEC_PATH: tempRoot,
        REAL_GIT_EXEC_PATH: execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim()
      })
    } finally {
      vi.restoreAllMocks()
      fs.rmSync(tempRoot, { recursive: true, force: true })
    }
  }
)
