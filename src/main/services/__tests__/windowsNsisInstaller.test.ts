import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..')

describe('Windows NSIS installer contract', () => {
  const nsisScript = readFileSync(path.join(REPO_ROOT, 'build/nsis-installer.nsh'), 'utf8')

  it('replaces PowerShell process detection with an in-process Win32 $INSTDIR\\ check and 32-bit guard', () => {
    expect(nsisScript).toContain('!if ${NSIS_PTR_SIZE} != 4')
    expect(nsisScript).toContain('!define CHERRY_UPDATE_EXIT_GRACE_MS 22000')
    expect(nsisScript).toContain('!macro customCheckAppRunning')
    expect(nsisScript).toContain('kernel32::CreateToolhelp32Snapshot(i 2, i 0)')
    expect(nsisScript).toContain('kernel32::QueryFullProcessImageNameW')
    expect(nsisScript).toContain('kernel32::TerminateProcess')

    const macroStart = nsisScript.indexOf('!macro customCheckAppRunning')
    const macroEnd = nsisScript.indexOf('!macroend', macroStart)
    const macroBody = nsisScript.slice(macroStart, macroEnd)
    expect(macroBody.toLowerCase()).not.toContain('powershell')
  })

  it('skips interactive wizard pages during --updated and relaunches automatically when --force-run is set', () => {
    expect(nsisScript).toContain('!macro customInstallMode')
    expect(nsisScript).toContain('!macro customFinishPage')
    expect(nsisScript).toContain('Function cherryFinishPagePre')
    expect(nsisScript).toContain('${If} ${isUpdated}')
    expect(nsisScript).toContain('${AndIf} ${isForceRun}')
    expect(nsisScript).toContain('${AndIfNot} ${Silent}')
    expect(nsisScript).toContain('HideWindow')
    expect(nsisScript).toContain('SetAutoClose true')
  })

  it('repairs shortcuts retargeted into \\old-install\\ across Start Menu, Desktop, and Taskbar', () => {
    expect(nsisScript).toContain('!macro CHERRY_READ_SHORTCUT_TARGET LINK OUT')
    expect(nsisScript).toContain('!macro CHERRY_REPAIR_MOVED_SHORTCUT LINK')
    expect(nsisScript).toContain('\\old-install\\${APP_EXECUTABLE_FILENAME}')
    expect(nsisScript).toContain('!insertmacro CHERRY_REPAIR_MOVED_SHORTCUT "$newStartMenuLink"')
    expect(nsisScript).toContain('!insertmacro CHERRY_REPAIR_MOVED_SHORTCUT "$newDesktopLink"')
    expect(nsisScript).toContain(
      '!insertmacro CHERRY_REPAIR_MOVED_SHORTCUT "$QUICKLAUNCH\\User Pinned\\TaskBar\\${SHORTCUT_NAME}.lnk"'
    )
  })
})

describe('electron-builder migrations extraResources filter', () => {
  it('packages runtime SQL migrations and _journal.json while excluding design-time snapshots', () => {
    const config = parse(readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8')) as {
      extraResources: Array<{ from: string; to: string; filter?: string[] }>
    }
    const migrationsEntry = config.extraResources.find((entry) => entry.from === 'migrations/sqlite-drizzle')

    expect(migrationsEntry).toEqual({
      from: 'migrations/sqlite-drizzle',
      to: 'migrations/sqlite-drizzle',
      filter: ['*.sql', 'meta/_journal.json']
    })

    const journal = JSON.parse(
      readFileSync(path.join(REPO_ROOT, 'migrations/sqlite-drizzle/meta/_journal.json'), 'utf8')
    ) as { entries: Array<{ tag: string }> }
    for (const entry of journal.entries) {
      expect(existsSync(path.join(REPO_ROOT, 'migrations/sqlite-drizzle', `${entry.tag}.sql`))).toBe(true)
    }
  })
})
