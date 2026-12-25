import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'vitest'

import { loadPiSdk } from './piSdk'

test.runIf(process.platform === 'win32')(
  'Pi PowerShell writes and reads a Unicode filename with spaces',
  { tags: ['native/windows'] },
  async ({ onTestFinished }) => {
    const directory = await mkdtemp(join(tmpdir(), 'cherry-powershell-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const { createPowerShellTool } = await loadPiSdk()
    const filename = '报告 with spaces.txt'
    const text = 'PowerShell 正常'
    const result = await createPowerShellTool(directory).execute('native-roundtrip', {
      command:
        "Set-Content -LiteralPath './报告 with spaces.txt' -Value 'PowerShell 正常' -Encoding utf8; Get-Content -LiteralPath './报告 with spaces.txt'"
    })

    expect((await readFile(join(directory, filename), 'utf8')).replace(/^\uFEFF/, '').trim()).toBe(text)
    expect(result.content).toContainEqual({ type: 'text', text: expect.stringContaining(text) })
  }
)
