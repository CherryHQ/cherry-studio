import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  AUDIT_SCHEMA_VERSION,
  auditUiComposition,
  auditUiCompositionWithDetails,
  isDeclaredUiSpecifier,
  loadUiExportMatchers,
  runCli
} from '../ui-composition-audit'

const tempDirs: string[] = []

async function createTempFixture(exportsMap?: Record<string, unknown>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ui-composition-audit-'))
  tempDirs.push(dir)
  if (exportsMap) {
    await writeFile(
      dir,
      'packages/ui/package.json',
      JSON.stringify({ name: '@cherrystudio/ui', exports: exportsMap }, null, 2)
    )
  }
  return dir
}

async function writeFile(rootDir: string, relativePath: string, content: string): Promise<void> {
  const filePath = path.join(rootDir, relativePath)
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, content, 'utf8')
}

function createMemoryWriter(): { output: () => string; write: (chunk: string | Uint8Array) => boolean } {
  let buffer = ''
  return {
    output: () => buffer,
    write: (chunk: string | Uint8Array) => {
      buffer += String(chunk)
      return true
    }
  }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

describe('ui-composition-audit', () => {
  it('counts rawButton split by scope and ignores Button components and comments/strings', async () => {
    const rootDir = await createTempFixture({ '.': './dist/index.mjs' })
    await writeFile(
      rootDir,
      'src/renderer/ButtonUsage.tsx',
      `import { Button } from '@cherrystudio/ui'

// <button>in comment</button>
/* <button>in block comment</button> */
const text = '<button>in string</button>'
const tmpl = \`<button>in template</button>\`

export function Demo() {
  return (
    <div>
      <button type="button">raw-1</button>
      <button>raw-2</button>
      <Button>{text}{tmpl}</Button>
    </div>
  )
}
`
    )
    await writeFile(
      rootDir,
      'packages/ui/src/primitives/button.tsx',
      `export function Button() {
  return <button type="button">primitive</button>
}
`
    )

    const report = await auditUiComposition({ rootDir })

    expect(report.counts.rawButton).toEqual({
      total: 3,
      primaryRenderer: 2,
      byScope: { packagesUi: 1, renderer: 2 }
    })
  })

  it('dynamically resolves declared exports including wildcards and flags undeclared deep imports', async () => {
    const rootDir = await createTempFixture({
      '.': './dist/index.mjs',
      './components': './dist/components.mjs',
      './styles/tokens.css': './dist/styles/tokens.css',
      './icons/*': './dist/icons/*.mjs'
    })
    await writeFile(
      rootDir,
      'src/renderer/Imports.ts',
      `import { Button } from '@cherrystudio/ui'
import { Card } from '@cherrystudio/ui/components'
import { Sun } from '@cherrystudio/ui/icons/sun'
import { cn } from '@cherrystudio/ui/lib/utils'
export { foo } from '@cherrystudio/ui/internal/foo'
export * from '@cherrystudio/ui/internal/bar'
export async function load() {
  await import('@cherrystudio/ui/internal/dyn')
  return require('@cherrystudio/ui/internal/req')
}
// import '@cherrystudio/ui/internal/comment'
const fake = "import '@cherrystudio/ui/internal/string'"
export { Button, Card, Sun, cn, fake }
`
    )
    await writeFile(
      rootDir,
      'packages/ui/src/Widget.ts',
      `import { cn } from '@cherrystudio/ui/lib/utils'
import '@cherrystudio/ui/styles/tokens.css'
export { cn }
`
    )

    const initial = await auditUiComposition({ rootDir })
    expect(initial.declaredUiExports).toEqual(['.', './components', './icons/*', './styles/tokens.css'])
    expect(initial.counts.undeclaredUiDeepImport).toEqual({
      total: 6,
      primaryRenderer: 5,
      byScope: { packagesUi: 1, renderer: 5 },
      bySpecifier: {
        '@cherrystudio/ui/internal/bar': 1,
        '@cherrystudio/ui/internal/dyn': 1,
        '@cherrystudio/ui/internal/foo': 1,
        '@cherrystudio/ui/internal/req': 1,
        '@cherrystudio/ui/lib/utils': 2
      },
      bySpecifierByScope: {
        packagesUi: {
          '@cherrystudio/ui/lib/utils': 1
        },
        renderer: {
          '@cherrystudio/ui/internal/bar': 1,
          '@cherrystudio/ui/internal/dyn': 1,
          '@cherrystudio/ui/internal/foo': 1,
          '@cherrystudio/ui/internal/req': 1,
          '@cherrystudio/ui/lib/utils': 1
        }
      }
    })

    // Dynamically adding ./lib/utils to exports removes it from undeclared counts.
    await writeFile(
      rootDir,
      'packages/ui/package.json',
      JSON.stringify({
        name: '@cherrystudio/ui',
        exports: {
          '.': './dist/index.mjs',
          './components': './dist/components.mjs',
          './styles/tokens.css': './dist/styles/tokens.css',
          './icons/*': './dist/icons/*.mjs',
          './lib/utils': './dist/lib/utils.mjs'
        }
      })
    )
    const updated = await auditUiComposition({ rootDir })
    expect(updated.counts.undeclaredUiDeepImport.total).toBe(4)
    expect(updated.counts.undeclaredUiDeepImport.primaryRenderer).toBe(4)
    expect(updated.counts.undeclaredUiDeepImport.byScope.packagesUi).toBe(0)

    const { matchers } = await loadUiExportMatchers(path.join(rootDir, 'packages/ui/package.json'))
    expect(isDeclaredUiSpecifier('@cherrystudio/ui/icons/moon', matchers)).toBe(true)
    expect(isDeclaredUiSpecifier('@cherrystudio/ui/icons/', matchers)).toBe(false)
  })

  it('counts rendererDirectRadixImport only in renderer and excludes packages/ui', async () => {
    const rootDir = await createTempFixture({ '.': './dist/index.mjs' })
    await writeFile(
      rootDir,
      'src/renderer/Radix.tsx',
      `import { Slot } from '@radix-ui/react-slot'
export * from '@radix-ui/react-roving-focus'
export async function loadRadix() {
  await import('@radix-ui/react-dialog/subpath')
  return require('@radix-ui/react-slot')
}
// import '@radix-ui/react-popover'
const s = "import '@radix-ui/react-tooltip'"
export { Slot, s }
`
    )
    await writeFile(
      rootDir,
      'packages/ui/src/primitives/dialog.tsx',
      `import * as DialogPrimitive from '@radix-ui/react-dialog'
export { DialogPrimitive }
`
    )

    const report = await auditUiComposition({ rootDir })
    expect(report.counts.rendererDirectRadixImport).toEqual({
      total: 4,
      byPackage: {
        '@radix-ui/react-dialog': 1,
        '@radix-ui/react-roving-focus': 1,
        '@radix-ui/react-slot': 2
      }
    })
  })

  it('counts popupConfirmCall variants while keeping showConfirm separate from total', async () => {
    const rootDir = await createTempFixture({ '.': './dist/index.mjs' })
    await writeFile(
      rootDir,
      'src/renderer/PopupCalls.ts',
      `import { popup as renamedPopup, popupService } from '@renderer/services/popup'

// popup.confirm({ title: 'comment' })
const doc = "popup.confirm({ title: 'string' })"
const refOnly = popup.confirm

export async function run(popup: { confirm: (o: unknown) => Promise<boolean> }) {
  await popup.confirm({ title: 'a' })
  await popup?.confirm({ title: 'b' })
  await popup['confirm']({ title: 'c' })
  await renamedPopup.confirm({ title: 'd' })
  await popupService.showConfirm('confirm', { title: 'secondary' })
  await popupService.showConfirm('error', { title: 'ignored' })
  return { doc, refOnly }
}
`
    )

    const report = await auditUiComposition({ rootDir })
    expect(report.counts.popupConfirmCall).toEqual({
      total: 4,
      breakdown: {
        popupConfirm: 4,
        showConfirm: 1
      }
    })
  })

  it('applies Option A localOverlayOverrides rules for dialog, popover, and tooltip', async () => {
    const rootDir = await createTempFixture({ '.': './dist/index.mjs' })
    await writeFile(
      rootDir,
      'src/renderer/Overlays.tsx',
      `import { DialogContent, PopoverContent, Tooltip, TooltipContent } from '@cherrystudio/ui'
import { DialogContent as LocalDialogContent } from './localDialog'

const WIDTH_CLASS = 'sm:max-w-[420px]'
const POPOVER_SURFACE = 'rounded-xl shadow-lg'
const SLOT_OVERRIDES = { arrow: 'fill-red-500' }

export function Overlays({ open }: { open: boolean }) {
  return (
    <>
      <DialogContent overlayClassName="bg-black/50" className="max-w-lg p-0" />
      <DialogContent className={WIDTH_CLASS} />
      <DialogContent className={cn('flex flex-col', open && 'gap-0')} />
      <DialogContent size="sm" className="flex flex-col overflow-hidden" />
      <DialogContent className="[&>svg]:w-4" />
      <LocalDialogContent className="max-w-lg p-0" />

      <PopoverContent className="bg-card p-2" />
      <PopoverContent className={POPOVER_SURFACE} />
      <PopoverContent className="w-80 max-h-96" />
      <PopoverContent surface="bare" className="bg-card p-0" />
      <PopoverContent surface={'bare'} className="bg-card p-0" />
      <PopoverContent surface={\`bare\`} className="bg-card p-0" />
      <PopoverContent surface={'bare' as const} className="bg-card p-0" />

      <Tooltip className="max-w-sm px-2" content="a"><span /></Tooltip>
      <Tooltip classNames={{ content: 'text-[10px]' }} content="b"><span /></Tooltip>
      <Tooltip classNames={SLOT_OVERRIDES} content="c"><span /></Tooltip>
      <TooltipContent className="p-4">d</TooltipContent>
      <Tooltip classNames={{ placeholder: 'block' }} content="ok"><span /></Tooltip>
      <Tooltip content="plain"><span /></Tooltip>
    </>
  )
}
`
    )

    const report = await auditUiComposition({ rootDir })
    expect(report.counts.localOverlayOverrides).toEqual({
      total: 9,
      breakdown: {
        dialog: 3,
        popover: 2,
        tooltip: 4
      }
    })
  })

  it('counts all 8 duplicatedRecipes sub-items and skips type-only imports and exclusions', async () => {
    const rootDir = await createTempFixture({ '.': './dist/index.mjs' })
    await writeFile(
      rootDir,
      'src/renderer/pages/Recipes.tsx',
      `import { Search } from 'lucide-react'
import { Button, Dialog, DialogFooter, Input, InputGroup, InputGroupAddon, InputGroupInput } from '@cherrystudio/ui'
import Selector from '@renderer/components/Selector'
import CopyButton from '../components/CopyButton'
import ActionIconButton from '@renderer/components/ActionIconButton'
import HorizontalScrollContainer from '@renderer/components/HorizontalScrollContainer'
import { SidebarTooltip } from '@renderer/components/Sidebar/Tooltip'
import { OverflowTooltip } from '@renderer/components/OverflowTooltip'
import { EmptyState } from '@renderer/components/chat/primitives'
import type { SelectorProps } from '@renderer/components/Selector'
import { type CopyButtonProps } from '@renderer/components/CopyButton'

export type _Refs = SelectorProps | CopyButtonProps

export function Demo() {
  return (
    <div>
      <Selector />
      <CopyButton />
      <ActionIconButton />
      <HorizontalScrollContainer />
      <SidebarTooltip content="a"><span /></SidebarTooltip>
      <OverflowTooltip content="b"><span /></OverflowTooltip>
      <EmptyState />

      {/* Positive inline confirm dialog */}
      <Dialog>
        <DialogFooter>
          <Button>Cancel</Button>
          <Button>Confirm</Button>
        </DialogFooter>
      </Dialog>

      {/* Negative: only 1 button */}
      <Dialog>
        <DialogFooter>
          <Button>Close</Button>
        </DialogFooter>
      </Dialog>

      {/* Positive inline search input */}
      <div className="relative">
        <Search />
        <Input />
      </div>

      {/* Negative: InputGroup pattern */}
      <InputGroup>
        <InputGroupAddon>
          <Search />
        </InputGroupAddon>
        <InputGroupInput />
      </InputGroup>

      {/* Negative: Search inside Button */}
      <div>
        <Input />
        <Button><Search /></Button>
      </div>
    </div>
  )
}
`
    )
    await writeFile(
      rootDir,
      'src/renderer/components/PopupHost/ConfirmPopupItem.tsx',
      `import { Button, Dialog, DialogFooter } from '@cherrystudio/ui'
export function ConfirmPopupItem() {
  return (
    <Dialog>
      <DialogFooter>
        <Button>Cancel</Button>
        <Button>OK</Button>
      </DialogFooter>
    </Dialog>
  )
}
`
    )
    await writeFile(
      rootDir,
      'src/renderer/components/popups/ConfirmActionPopup.tsx',
      `import { Button, Dialog, DialogFooter } from '@cherrystudio/ui'
export function ConfirmActionPopup() {
  return (
    <Dialog>
      <DialogFooter>
        <Button>Cancel</Button>
        <Button>OK</Button>
      </DialogFooter>
    </Dialog>
  )
}
`
    )
    await writeFile(
      rootDir,
      'src/renderer/components/chat/primitives/index.ts',
      `export { ContextMenu } from './ContextMenu'
export { EmptyState } from './EmptyState'
export * from './Toolbar'
`
    )
    await writeFile(
      rootDir,
      'src/renderer/components/chat/primitives/Panel.tsx',
      `import { Toolbar } from './Toolbar'
import { EmptyState } from '@renderer/components/chat/primitives'
export const Panel = () => [Toolbar, EmptyState]
`
    )

    const report = await auditUiComposition({ rootDir })
    expect(report.counts.duplicatedRecipes).toEqual({
      total: 9,
      breakdown: {
        chatLocalPrimitivesImport: 1,
        inlineConfirmDialogRecipe: 1,
        inlineSearchInputRecipe: 1,
        legacyLocalSelectorImport: 1,
        localActionIconButtonImport: 1,
        localCopyButtonImport: 1,
        localHorizontalScrollImport: 1,
        localTooltipWrapperImport: 2
      }
    })
  })

  it('returns zero counts without throwing for empty directories and excludes test/generated files', async () => {
    const emptyDir = await createTempFixture()
    const emptyReport = await auditUiComposition({ rootDir: emptyDir })
    expect(emptyReport.schemaVersion).toBe(AUDIT_SCHEMA_VERSION)
    expect(emptyReport.scannedFiles.total).toBe(0)
    expect(emptyReport.declaredUiExports).toEqual([])
    expect(emptyReport.counts.rawButton.total).toBe(0)
    expect(emptyReport.counts.undeclaredUiDeepImport.total).toBe(0)
    expect(emptyReport.counts.rendererDirectRadixImport.total).toBe(0)
    expect(emptyReport.counts.popupConfirmCall.total).toBe(0)
    expect(emptyReport.counts.localOverlayOverrides.total).toBe(0)
    expect(emptyReport.counts.duplicatedRecipes.total).toBe(0)
    expect(emptyReport.parseErrors).toEqual([])

    const fixtureDir = await createTempFixture({ '.': './dist/index.mjs' })
    const excludedContent = `import { Slot } from '@radix-ui/react-slot'\nimport '@cherrystudio/ui/lib/utils'\nexport const x = () => <button>{Slot}</button>\n`
    await writeFile(fixtureDir, 'src/renderer/__tests__/A.tsx', excludedContent)
    await writeFile(fixtureDir, 'src/renderer/__mocks__/B.tsx', excludedContent)
    await writeFile(fixtureDir, 'src/renderer/dist/C.tsx', excludedContent)
    await writeFile(fixtureDir, 'src/renderer/stories/D.tsx', excludedContent)
    await writeFile(fixtureDir, 'src/renderer/E.test.tsx', excludedContent)
    await writeFile(fixtureDir, 'src/renderer/F.spec.ts', excludedContent)
    await writeFile(fixtureDir, 'src/renderer/G.stories.tsx', excludedContent)
    await writeFile(fixtureDir, 'src/renderer/H.d.ts', excludedContent)
    await writeFile(fixtureDir, 'src/renderer/routeTree.gen.ts', excludedContent)
    const generatedAvatarContent = `import { Avatar, AvatarFallback } from '@cherrystudio/ui/components/primitives/avatar'\nimport { cn } from '@cherrystudio/ui/lib/utils'\nexport const IconAvatar = () => ({ Avatar, AvatarFallback, cn })\n`
    await writeFile(fixtureDir, 'packages/ui/src/components/icons/models/openai/avatar.tsx', generatedAvatarContent)
    await writeFile(fixtureDir, 'packages/ui/src/components/icons/providers/openai/avatar.tsx', generatedAvatarContent)
    await writeFile(fixtureDir, 'packages/ui/src/components/icons/general/foo.tsx', generatedAvatarContent)

    const excludedReport = await auditUiComposition({ rootDir: fixtureDir })
    expect(excludedReport.scannedFiles.total).toBe(0)
    expect(excludedReport.counts.rawButton.total).toBe(0)
    expect(excludedReport.counts.undeclaredUiDeepImport.total).toBe(0)
    expect(excludedReport.counts.rendererDirectRadixImport.total).toBe(0)

    const handwrittenContent = `import { cn } from '@cherrystudio/ui/lib/utils'\nexport const ok = cn\n`
    await writeFile(fixtureDir, 'packages/ui/src/components/primitives/avatar.tsx', handwrittenContent)
    await writeFile(fixtureDir, 'packages/ui/src/components/icons/loader.ts', handwrittenContent)

    const handwrittenReport = await auditUiComposition({ rootDir: fixtureDir })
    expect(handwrittenReport.scannedFiles.total).toBe(2)
    expect(handwrittenReport.scannedFiles.byScope.packagesUi).toBe(2)
    expect(handwrittenReport.counts.undeclaredUiDeepImport.byScope.packagesUi).toBe(2)
    expect(handwrittenReport.counts.undeclaredUiDeepImport.total).toBe(2)
  })

  it('produces byte-for-byte deterministic JSON across repeated runs and supports --details / error handling', async () => {
    const rootDir = await createTempFixture({ '.': './dist/index.mjs' })
    await writeFile(
      rootDir,
      'src/renderer/b.tsx',
      `import '@cherrystudio/ui/lib/utils'\nexport const B = () => <button>b</button>\n`
    )
    await writeFile(
      rootDir,
      'src/renderer/a.tsx',
      `import { Slot } from '@radix-ui/react-slot'\nexport const A = () => <button>{Slot}</button>\n`
    )

    const run1Out = createMemoryWriter()
    const run2Out = createMemoryWriter()
    const errWriter = createMemoryWriter()

    const code1 = await runCli(['--json', '--root', rootDir], { stdout: run1Out, stderr: errWriter })
    const code2 = await runCli(['--json', '--root', rootDir], { stdout: run2Out, stderr: errWriter })

    expect(code1).toBe(0)
    expect(code2).toBe(0)
    expect(errWriter.output()).toBe('')
    expect(run1Out.output()).toBe(run2Out.output())

    const parsed = JSON.parse(run1Out.output())
    expect(parsed.schemaVersion).toBe(AUDIT_SCHEMA_VERSION)
    expect(parsed.rules).toBeDefined()
    expect(parsed.findings).toBeUndefined()

    const jsonDetailsOut = createMemoryWriter()
    const jsonDetailsCode = await runCli(['--json', '--details', '--root', rootDir], {
      stdout: jsonDetailsOut,
      stderr: errWriter
    })
    expect(jsonDetailsCode).toBe(0)
    expect(errWriter.output()).toBe('')
    const parsedDetails = JSON.parse(jsonDetailsOut.output())
    expect(
      parsedDetails.findings.map(
        (f: { file: string; line: number; ruleId: string }) => `${f.file}:${f.line}:${f.ruleId}`
      )
    ).toEqual([
      'src/renderer/a.tsx:1:rendererDirectRadixImport',
      'src/renderer/a.tsx:2:rawButton',
      'src/renderer/b.tsx:1:undeclaredUiDeepImport',
      'src/renderer/b.tsx:2:rawButton'
    ])

    const textDetailsOut = createMemoryWriter()
    const textDetailsCode = await runCli(['--details', '--root', rootDir], {
      stdout: textDetailsOut,
      stderr: errWriter
    })
    expect(textDetailsCode).toBe(0)
    expect(errWriter.output()).toBe('')
    expect(textDetailsOut.output()).toContain('Findings (4):')
    expect(textDetailsOut.output()).toContain(
      'src/renderer/a.tsx:1:1 [rendererDirectRadixImport/rendererDirectRadixImport]'
    )
    expect(textDetailsOut.output()).toContain('src/renderer/a.tsx:2:')
    expect(textDetailsOut.output()).toContain('src/renderer/b.tsx:1:')
    expect(textDetailsOut.output()).toContain('src/renderer/b.tsx:2:')

    const detailsReport = await auditUiCompositionWithDetails({ rootDir })
    expect(detailsReport.findings).toEqual(parsedDetails.findings)

    const badOut = createMemoryWriter()
    const badErr = createMemoryWriter()
    const badCode = await runCli(['--nope'], { stdout: badOut, stderr: badErr })
    expect(badCode).toBe(1)
    expect(badErr.output()).toContain('Unknown argument: --nope')
  })
})
