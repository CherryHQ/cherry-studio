import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { lintFixture } from './lint-fixture'

function lint(source: string, filename = 'example.tsx') {
  return lintFixture(source, filename, {
    jsPlugins: [fileURLToPath(new URL('../ui-composition.mjs', import.meta.url))],
    rules: {
      'cherry-ui/explicit-nested-button-icon-size': 'error',
      'cherry-ui/no-handwritten-menu-row': 'error',
      'cherry-ui/no-popover-menu': 'error',
      'cherry-ui/no-header-in-setting-group': 'error',
      'cherry-ui/dropdown-consistent-inset': 'error',
      'cherry-ui/no-dark-variant-shadowing': 'error',
      'cherry-ui/no-bare-span-element-wrapper': 'error',
      'cherry-ui/no-inline-box-in-nonflex-wrapper': 'error'
    }
  })
}
describe('cherry-ui/no-handwritten-menu-row', () => {
  it('rejects custom full-width selection buttons in lists, including conditional classes', () => {
    const messages = lint(`
      import {MenuList as Rows} from '@cherrystudio/ui'
      const rows = <Rows>
        <div role="listitem"><button aria-pressed={active} className="flex w-full hover:bg-accent aria-pressed:bg-accent" /></div>
        <button data-active={active} className={cn('w-full', active && 'bg-accent')} />
      </Rows>
      const list = <ul><li><button aria-current="page" className="w-full" /></li></ul>
    `)
    expect(messages.map((m) => m.ruleId)).toEqual(Array(3).fill('cherry-ui/no-handwritten-menu-row'))
  })

  it('allows shared rows, toolbar toggles, list actions and controls with their own roles', () => {
    expect(
      lint(`
      import {MenuList, MenuItem} from '@cherrystudio/ui'
      const rows = <MenuList>
        <MenuItem active={active} aria-pressed={active} label="Model" />
        <button className="w-full">Download</button>
        <button aria-pressed={favorite}>Star</button>
        <button className="w-full" role="tab" aria-selected={active}>Details</button>
      </MenuList>
      const toggle = <button className="w-full" aria-pressed={active}>Filter</button>
    `)
    ).toEqual([])
  })
})

describe('cherry-ui/no-popover-menu', () => {
  it('rejects MenuList and MenuItem nested inside PopoverContent', () => {
    const messages = lint(`
      import { MenuItem, MenuList, Popover, PopoverContent } from '@cherrystudio/ui'
      export const Demo = () => (
        <Popover>
          <PopoverContent>
            <MenuList>
              <MenuItem label="All" />
            </MenuList>
          </PopoverContent>
        </Popover>
      )
    `)
    expect(messages.map((m) => m.ruleId)).toEqual(['cherry-ui/no-popover-menu', 'cherry-ui/no-popover-menu'])
  })

  it('recognizes aliased and namespace imports while ignoring unrelated packages or static MenuLists', () => {
    expect(
      lint(`
        import * as UI from '@cherrystudio/ui'
        export const Bad = () => <UI.PopoverContent><UI.MenuList /></UI.PopoverContent>
      `)
    ).toHaveLength(1)

    expect(
      lint(`
        import { MenuItem, MenuList, PopoverContent } from '@cherrystudio/ui'
        export const StaticNav = () => (
          <>
            <MenuList><MenuItem label="General" /></MenuList>
            <PopoverContent><div>Custom panel</div></PopoverContent>
          </>
        )
      `)
    ).toEqual([])

    expect(
      lint(`
        import { MenuList, PopoverContent } from 'other-ui'
        export const Unrelated = () => <PopoverContent><MenuList /></PopoverContent>
      `)
    ).toEqual([])
  })
})

describe('cherry-ui/no-header-in-setting-group', () => {
  it('rejects SettingsPageHeader inside SettingGroup and allows it as a sibling above SettingGroup', () => {
    const bad = lint(`
      import { SettingGroup, SettingsContentColumn, SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
      export const Bad = () => (
        <SettingsContentColumn>
          <SettingGroup>
            <SettingsPageHeader title="Selection" />
          </SettingGroup>
        </SettingsContentColumn>
      )
    `)
    expect(bad).toHaveLength(1)
    expect(bad[0].ruleId).toBe('cherry-ui/no-header-in-setting-group')

    const good = lint(`
      import { SettingGroup, SettingsContentColumn, SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
      export const Good = () => (
        <SettingsContentColumn>
          <SettingsPageHeader title="Selection" />
          <SettingGroup><div>Row</div></SettingGroup>
        </SettingsContentColumn>
      )
    `)
    expect(good).toEqual([])
  })

  it('recognizes relative imports on Windows-style file paths', () => {
    const badSettings = lint(
      `
        import { SettingGroup, SettingsPageHeader } from '../../components/SettingsPrimitives'
        export const Bad = () => (
          <SettingGroup>
            <SettingsPageHeader title="Selection" />
          </SettingGroup>
        )
      `,
      'C:\\repo\\src\\renderer\\pages\\settings\\SelectionSettings.tsx'
    )
    expect(badSettings.map((m) => m.ruleId)).toEqual(['cherry-ui/no-header-in-setting-group'])

    const badUi = lint(
      `
        import { MenuList, PopoverContent } from './menu'
        export const Bad = () => <PopoverContent><MenuList /></PopoverContent>
      `,
      'C:\\repo\\packages\\ui\\src\\components\\composites\\Demo.tsx'
    )
    expect(badUi.map((m) => m.ruleId)).toEqual(['cherry-ui/no-popover-menu'])
  })
})

describe('cherry-ui/dropdown-consistent-inset', () => {
  it('rejects plain SubTrigger or Item missing inset alongside CheckboxItem or RadioItem', () => {
    const bad = lint(`
      import {
        DropdownMenuCheckboxItem,
        DropdownMenuContent,
        DropdownMenuItem,
        DropdownMenuSub,
        DropdownMenuSubContent,
        DropdownMenuSubTrigger
      } from '@cherrystudio/ui'
      export const Bad = () => (
        <DropdownMenuContent>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>Tree Position</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem>Left</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuCheckboxItem checked>Auto Save</DropdownMenuCheckboxItem>
          <DropdownMenuItem>Reset</DropdownMenuItem>
        </DropdownMenuContent>
      )
    `)
    expect(bad).toHaveLength(2)
    expect(bad.every((m) => m.ruleId === 'cherry-ui/dropdown-consistent-inset')).toBe(true)
  })

  it('allows inset items, items with leading icons, and indicator-free menus', () => {
    const good = lint(`
      import {
        DropdownMenuCheckboxItem,
        DropdownMenuContent,
        DropdownMenuItem,
        DropdownMenuSub,
        DropdownMenuSubContent,
        DropdownMenuSubTrigger
      } from '@cherrystudio/ui'
      import { RotateCcw } from 'lucide-react'
      export const Good = () => (
        <DropdownMenuContent>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger inset>Tree Position</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem>Left</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuCheckboxItem checked>Auto Save</DropdownMenuCheckboxItem>
          <DropdownMenuItem><RotateCcw />Reset</DropdownMenuItem>
        </DropdownMenuContent>
      )
    `)
    expect(good).toEqual([])
  })
})

describe('cherry-ui/no-dark-variant-shadowing', () => {
  it('rejects bare dark: color utilities shadowing un-darked state variants in className and cva', () => {
    const jsxBad = lint(`
      export const Pill = () => (
        <button className="bg-foreground/[0.06] dark:bg-foreground/[0.07] data-[state=on]:bg-foreground" />
      )
    `)
    expect(jsxBad).toHaveLength(1)
    expect(jsxBad[0].ruleId).toBe('cherry-ui/no-dark-variant-shadowing')

    const cvaBad = lint(`
      export const pillVariants = cva('text-muted-foreground dark:text-muted-foreground', {
        variants: {
          tone: {
            default: 'hover:text-foreground'
          }
        }
      })
    `)
    expect(cvaBad).toHaveLength(1)
    expect(cvaBad[0].ruleId).toBe('cherry-ui/no-dark-variant-shadowing')
  })

  it('allows scoped dark states, paired dark overrides, ternary branches, non-color utilities, and identical values', () => {
    const good = lint(`
      export const Good = ({ active }) => (
        <>
          <button className="data-[state=off]:bg-foreground/[0.06] dark:data-[state=off]:bg-foreground/[0.07] data-[state=on]:bg-foreground" />
          <button className="bg-neutral-900 hover:bg-neutral-800 dark:bg-neutral-100 dark:hover:bg-neutral-200" />
          <button className={cn(active ? 'data-[state=on]:bg-foreground' : 'dark:bg-muted/80')} />
          <button className="text-sm dark:text-muted-foreground hover:text-base" />
          <button className="dark:text-foreground hover:text-foreground" />
        </>
      )
    `)
    expect(good).toEqual([])
  })
})

describe('cherry-ui/explicit-nested-button-icon-size', () => {
  it('flags unsized Lucide icons behind DOM wrappers, including slotted buttons with an extra wrapper', () => {
    const messages = lint(`
      import { Button as Action, InputGroupButton } from '@cherrystudio/ui'
      import { Plus as Add } from 'lucide-react'
      export const Bad = () => <>
        <Action><span>{ready && <Add />}</span></Action>
        <Action asChild><a><span><Add /></span></a></Action>
        <InputGroupButton><div className="size-4"><Add /></div></InputGroupButton>
      </>
    `)
    expect(messages.map((message) => message.ruleId)).toEqual(
      Array(3).fill('cherry-ui/explicit-nested-button-icon-size')
    )
  })

  it('allows direct children, explicit dimensions, scoped wrapper styles and unrelated imports', () => {
    expect(
      lint(`
      import * as UI from '@cherrystudio/ui'
      import * as Icons from 'lucide-react'
      import { Button } from 'other-ui'
      export const Good = () => <>
        <UI.Button><>{ready && <Icons.Plus />}</></UI.Button>
        <UI.Button asChild><a><Icons.Plus /></a></UI.Button>
        <UI.Button><span><Icons.Plus size={12} /></span></UI.Button>
        <UI.Button><span><Icons.Plus className={cn('size-4', active && 'rotate-90')} /></span></UI.Button>
        <UI.Button><span className="[&>svg]:!size-4"><Icons.Plus /></span></UI.Button>
        <UI.Button className="[&_svg]:size-4"><span><Icons.Plus /></span></UI.Button>
        <UI.Button><span><Icons.Plus style={{width: 12, height: 12}} /></span></UI.Button>
        <Button><span><Icons.Plus /></span></Button>
      </>
    `)
    ).toEqual([])
  })
})

describe('cherry-ui/no-bare-span-element-wrapper', () => {
  it('rejects bare <span> wrapping JSX elements or local JSX variables inside flex containers and non-asChild Tooltips', () => {
    const messages = lint(`
      import { Flex, Tooltip } from '@cherrystudio/ui'
      const Badge = () => <span className="inline-flex items-center">Error</span>
      export const Bad = ({ ready }: { ready: boolean }) => {
        const indicator = <span className="inline-flex items-center gap-1">Error</span>
        return (
          <>
            <Tooltip content="details" classNames={{ placeholder: 'inline-flex shrink-0' }}>
              <span>{indicator}</span>
            </Tooltip>
            <div className="flex items-center gap-1">
              <span><Badge /></span>
              <span>{ready && <Badge />}</span>
            </div>
            <Flex className="items-center">
              <span>{indicator}</span>
            </Flex>
          </>
        )
      }
    `)
    expect(messages.map((m) => m.ruleId)).toEqual(Array(4).fill('cherry-ui/no-bare-span-element-wrapper'))
  })

  it('allows text spans, mixed prose spans, styled flex spans, direct Tooltip children, and asChild Tooltip spans', () => {
    const messages = lint(`
      import { Tooltip } from '@cherrystudio/ui'
      const Badge = () => <span className="inline-flex items-center">Error</span>
      export const Good = ({ label, t }: { label: string; t: (k: string) => string }) => {
        const indicator = <span className="inline-flex items-center gap-1">Error</span>
        return (
          <>
            <Tooltip content="details" classNames={{ placeholder: 'inline-flex shrink-0 items-center' }}>
              {indicator}
            </Tooltip>
            <Tooltip asChild content="details">
              <span>{indicator}</span>
            </Tooltip>
            <div className="flex items-center gap-1">
              <span>Save</span>
              <span>{label}</span>
              <span>{t('save')}</span>
              <span>Click <strong>here</strong></span>
              <span className="inline-flex items-center"><Badge /></span>
            </div>
          </>
        )
      }
    `)
    expect(messages).toEqual([])
  })
})

describe('cherry-ui/no-inline-box-in-nonflex-wrapper', () => {
  it('rejects inline-flex/inline-block children inside non-flex wrappers and default inline-block Tooltips', () => {
    const messages = lint(`
      import { Tooltip } from '@cherrystudio/ui'
      export const Bad = ({ failed }: { failed: boolean }) => {
        const pill = <span className="inline-flex items-center rounded-full px-2">Beta</span>
        return (
          <>
            <Tooltip content="info">
              <span className="inline-flex items-center">Error</span>
            </Tooltip>
            <Tooltip content="info">{pill}</Tooltip>
            <div className="flex items-center gap-2">
              <span aria-live="polite" className="min-w-0">
                {failed ? <span>Failed</span> : <span className="inline-flex items-center gap-1">Live</span>}
              </span>
              <div className="shrink-0">
                <span className="inline-block">Tag</span>
              </div>
            </div>
            <div className="inline-block">
              <span className="inline-flex items-center">Badge</span>
            </div>
          </>
        )
      }
    `)
    expect(messages.map((m) => m.ruleId)).toEqual(Array(5).fill('cherry-ui/no-inline-box-in-nonflex-wrapper'))
  })

  it('allows flex/inline-flex wrappers, asChild Tooltips, prose containers, and vertical flex columns', () => {
    const messages = lint(`
      import { Tooltip } from '@cherrystudio/ui'
      export const Good = () => (
        <>
          <Tooltip asChild content="info">
            <span className="inline-flex items-center">Error</span>
          </Tooltip>
          <Tooltip content="info" classNames={{ placeholder: 'inline-flex shrink-0 items-center' }}>
            <span className="inline-flex items-center">Error</span>
          </Tooltip>
          <div className="flex items-center gap-2">
            <span aria-live="polite" className="inline-flex min-w-0 items-center">
              <span className="inline-flex items-center gap-1">Live</span>
            </span>
            <div className="flex shrink-0 items-center">
              <span className="inline-flex items-center">Tag</span>
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <div>
              <span className="inline-flex items-center">Stacked badge</span>
            </div>
          </div>
          <div>
            See <span className="inline-flex items-center">tag</span> for details
          </div>
        </>
      )
    `)
    expect(messages).toEqual([])
  })
})
