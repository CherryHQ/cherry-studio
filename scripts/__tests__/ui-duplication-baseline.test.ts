import { describe, expect, test } from 'vitest'

import {
  analyzeSources,
  collectDeclaredUiSubpaths,
  compareReports,
  formatMarkdownReport,
  isAuditedSourcePath,
  isDeclaredUiSubpath
} from '../ui-duplication-baseline'

describe('ui-duplication-baseline', () => {
  test('excludes test, mock, story, bench, and non-source files', () => {
    expect(isAuditedSourcePath('src/renderer/components/Foo.tsx')).toBe(true)
    expect(isAuditedSourcePath('src/renderer/assets/styles/tailwind.css')).toBe(true)
    expect(isAuditedSourcePath('src/renderer/components/__tests__/Foo.test.tsx')).toBe(false)
    expect(isAuditedSourcePath('src/renderer/components/__mocks__/Foo.ts')).toBe(false)
    expect(isAuditedSourcePath('src/renderer/components/Foo.stories.tsx')).toBe(false)
    expect(isAuditedSourcePath('src/renderer/components/Foo.bench.ts')).toBe(false)
    expect(isAuditedSourcePath('src/renderer/components/README.md')).toBe(false)
  })

  test('distinguishes declared vs undeclared @cherrystudio/ui subpaths including wildcards', () => {
    const declared = collectDeclaredUiSubpaths({
      exports: {
        '.': './dist/index.mjs',
        './components': './dist/components/index.mjs',
        './utils': './dist/utils/index.mjs',
        './styles/theme.css': './dist/styles/theme.css',
        './icons/*': './dist/icons/*.mjs'
      }
    })

    expect(isDeclaredUiSubpath('components', declared)).toBe(true)
    expect(isDeclaredUiSubpath('utils', declared)).toBe(true)
    expect(isDeclaredUiSubpath('styles/theme.css', declared)).toBe(true)
    expect(isDeclaredUiSubpath('icons/providers', declared)).toBe(true)
    expect(isDeclaredUiSubpath('lib/utils', declared)).toBe(false)
    expect(isDeclaredUiSubpath('components/primitives/separator', declared)).toBe(false)
  })

  test('counts all tracked duplication, boundary, and override metrics accurately', () => {
    const declared = ['components', 'utils', 'styles/theme.css']
    const report = analyzeSources(
      [
        {
          relativePath: 'src/renderer/pages/settings/Example.tsx',
          content: `
            import { Slot } from '@radix-ui/react-slot'
            import { cn } from '@cherrystudio/ui/lib/utils'
            import { Button } from '@cherrystudio/ui/components'
            import { SettingDivider } from '@renderer/components/SettingsPrimitives'
            import { rowClass } from './ProviderSettings/primitives/classNames'
            import { ProviderField } from './ProviderSettings/primitives/ProviderSettingsPrimitives'
            import { UsageSection } from './UsageSettings/UsageSettingsPrimitives'

            export function Example() {
              const handleDelete = () => popup.confirm({ title: 'Delete' })
              return (
                <div className="z-10000 text-[11px] text-[13px]">
                  <button type="button">Raw</button>
                  <button>Raw2</button>
                  <DialogContent className="max-w-lg">
                    <PopoverContent className="p-2 w-64" />
                    <DropdownMenuContent className="w-48" />
                    <SelectContent className="max-h-60" />
                    <SelectDropdown items={[]} />
                  </DialogContent>
                  <SettingDivider />
                </div>
              )
            }
          `
        },
        {
          relativePath: 'src/renderer/pages/settings/ProviderSettings/primitives/ProviderSettingsPrimitives.tsx',
          content: `import { providerSettingsTypography } from './classNames'`
        },
        {
          relativePath: 'src/renderer/services/popup/PopupService.ts',
          content: `
            // Popup service internals should not count as legacy popup.confirm callers
            export const popup = { confirm: () => true }
            popup.confirm()
          `
        },
        {
          relativePath: 'src/renderer/components/__tests__/Ignored.test.tsx',
          content: `
            import { Slot } from '@radix-ui/react-slot'
            export const x = <button>ignored</button>
          `
        },
        {
          relativePath: 'src/renderer/assets/styles/custom.css',
          content: `
            @import '@cherrystudio/ui/styles/theme.css';
            @import '@cherrystudio/ui/styles/undeclared.css';
            .overlay { /* z-[10010] */ }
          `
        }
      ],
      declared
    )

    expect(report.scannedFiles).toBe(4)
    expect(report.metrics.rawButtonElements).toEqual({
      occurrences: 2,
      files: 1,
      fileList: ['src/renderer/pages/settings/Example.tsx']
    })
    expect(report.metrics.directRadixImports).toEqual({
      occurrences: 1,
      files: 1,
      fileList: ['src/renderer/pages/settings/Example.tsx']
    })
    expect(report.metrics.undeclaredUiSubpathImports).toEqual({
      occurrences: 2,
      files: 2,
      fileList: ['src/renderer/assets/styles/custom.css', 'src/renderer/pages/settings/Example.tsx']
    })
    expect(report.metrics.popupConfirmCalls).toEqual({
      occurrences: 1,
      files: 1,
      fileList: ['src/renderer/pages/settings/Example.tsx']
    })
    expect(report.metrics.providerSettingsClassNamesImports.files).toBe(2)
    expect(report.metrics.providerSettingsPrimitivesImports.files).toBe(1)
    expect(report.metrics.usageSettingsPrimitivesImports.files).toBe(1)
    expect(report.metrics.settingsPrimitivesImports.files).toBe(1)
    expect(report.metrics.localSettingDividerImports.occurrences).toBe(2)
    expect(report.metrics.dialogContentClassOverrides.files).toBe(1)
    expect(report.metrics.popoverContentClassOverrides.files).toBe(1)
    expect(report.metrics.dropdownMenuContentClassOverrides.files).toBe(1)
    expect(report.metrics.selectContentClassOverrides.files).toBe(1)
    expect(report.metrics.manualHighZIndexHacks.occurrences).toBe(2)
    expect(report.metrics.arbitrarySmallTextClasses.occurrences).toBe(2)
    expect(report.metrics.legacySelectorComposites.occurrences).toBe(1)
  })

  test('computes signed deltas and formats markdown comparison tables', () => {
    const declared = ['components']
    const baseline = analyzeSources(
      [
        {
          relativePath: 'src/renderer/A.tsx',
          content: `<button>one</button><button>two</button>`
        }
      ],
      declared
    )
    const current = analyzeSources(
      [
        {
          relativePath: 'src/renderer/A.tsx',
          content: `<button>one</button>`
        }
      ],
      declared
    )

    const comparisons = compareReports(baseline, current)
    const rawButtonRow = comparisons.find((row) => row.metric === 'rawButtonElements')
    expect(rawButtonRow).toEqual({
      metric: 'rawButtonElements',
      baselineOccurrences: 2,
      currentOccurrences: 1,
      deltaOccurrences: -1,
      baselineFiles: 1,
      currentFiles: 1,
      deltaFiles: 0
    })

    const markdown = formatMarkdownReport(current, comparisons)
    expect(markdown).toContain('| `rawButtonElements` | 2 / 1 | 1 / 1 | -1 / 0 |')
  })
})
