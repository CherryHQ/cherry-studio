import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { lintFixture } from './lint-fixture'

function lint(source: string, filename = 'example.tsx') {
  return lintFixture(source, filename, {
    jsPlugins: [fileURLToPath(new URL('../scroll-area.mjs', import.meta.url))],
    rules: {
      'cherry-scroll-area/no-container-padding': 'error',
      'cherry-scroll-area/no-native-scroll': 'error'
    }
  })
}
const named = 'import { ScrollArea } from "@cherrystudio/ui";'

describe('ScrollArea content padding ownership', () => {
  it.each(['p-3', 'md:px-4', 'hover:!pr-2', 'pb-[var(--inset)]!', 'rtl:ps-2', '[@media(min-width:40rem)]:py-2'])(
    'rejects container padding %s',
    (token) => {
      const messages = lint(`${named}<ScrollArea className="${token}" />`)
      expect(messages).toHaveLength(1)
      expect(messages[0].ruleId).toBe('cherry-scroll-area/no-container-padding')
      expect(messages[0].message).toContain('contentProps.className')
    }
  )

  it('recognizes aliased imports and static class helpers', () => {
    expect(
      lint(
        'import { ScrollArea as Scroller } from "@cherrystudio/ui"; const padding = "p-3"; <Scroller className={cn("h-full", active && padding)} />'
      )
    ).toHaveLength(1)
  })

  it('recognizes namespace imports and viewport props objects', () => {
    const messages = lint(
      'import * as UI from "@cherrystudio/ui"; const props = {className: "pl-5"}; <UI.ScrollArea viewportProps={{...props, tabIndex: 0}} />'
    )
    expect(messages).toHaveLength(1)
    expect(messages[0].message).toContain('viewportProps.className')
  })

  it('checks both branches of conditional viewport classes', () => {
    expect(lint(`${named}<ScrollArea viewportProps={{className: small ? 'p-2' : 'p-4'}} />`)).toHaveLength(2)
  })

  it('allows content padding, ancestor padding, dimensions and descendant styling', () => {
    expect(
      lint(
        `${named}<div className="p-4"><ScrollArea className="max-h-60 [&_p]:p-2" viewportProps={{className: 'overflow-x-hidden'}} contentProps={{className: 'pl-5 pr-3'}} /></div>`
      )
    ).toEqual([])
  })

  it('does not match unrelated components or shadowed imports', () => {
    expect(lint('import { ScrollArea } from "another-ui"; <ScrollArea className="p-3" />')).toEqual([])
    expect(lint(`${named}function Panel(ScrollArea) { return <ScrollArea className="p-3" /> }`)).toEqual([])
  })

  it('checks settings wrappers, aliases and namespaces without matching shadowed bindings', () => {
    const source = 'import { SettingsContentColumn as Settings } from "@renderer/components/SettingsPrimitives";'
    expect(lint(`${source}<Settings className="pt-2" />`)).toHaveLength(1)
    expect(lint(`${source}<Settings contentProps={{className: 'pt-8'}} />`)).toEqual([])
    expect(lint(`${source}function Panel(Settings) { return <Settings className="pt-2" /> }`)).toEqual([])
    expect(
      lint(
        'import * as Settings from "@renderer/components/SettingsPrimitives"; <Settings.SettingsContentColumn viewportProps={{className: "p-2"}} />'
      )
    ).toHaveLength(1)
  })

  it('does not interpret arbitrary function arguments as classes', () => {
    expect(lint(`${named}<ScrollArea className={translate('p-3')} />`)).toEqual([])
  })

  it.each(['DynamicVirtualList', 'GroupedVirtualList', 'GroupedSortableVirtualList'])(
    'rejects padding forwarded to the viewport by %s',
    (component) => {
      const source = `import { ${component} as List } from '@renderer/components/VirtualList';`
      expect(lint(`${source}<List className="px-4" />`)).toHaveLength(1)
      expect(lint(`${source}<List scrollAreaClassName="pr-2" />`)).toHaveLength(1)
      expect(lint(`${source}<List contentProps={{className: 'px-4'}} />`)).toEqual([])
    }
  )

  it('recognizes default and namespace virtual list imports', () => {
    expect(
      lint('import List from "@renderer/components/VirtualList/DynamicVirtualList"; <List className="px-3" />')
    ).toHaveLength(1)
    expect(
      lint('import * as Lists from "@renderer/components/VirtualList"; <Lists.GroupedVirtualList className="pb-4" />')
    ).toHaveLength(1)
  })

  it('catches padding in resolvable prop spreads and inline styles', () => {
    expect(lint(`${named}const props = {className: 'p-3'}; <ScrollArea {...props} />`)).toHaveLength(1)
    expect(lint(`${named}<ScrollArea style={{paddingInline: 12}} />`)).toHaveLength(1)
    expect(lint(`${named}<ScrollArea viewportProps={{style: {paddingTop: 8}}} />`)).toHaveLength(1)
    expect(
      lint(
        'import { DynamicVirtualList } from "@renderer/components/VirtualList"; <DynamicVirtualList scrollerStyle={{paddingBottom: 20}} />'
      )
    ).toHaveLength(1)
  })

  it('rejects arbitrary padding properties while allowing descendant padding', () => {
    expect(lint(`${named}<ScrollArea className="[padding-inline:12px]" />`)).toHaveLength(1)
    expect(lint(`${named}<ScrollArea className="[&>div]:px-3" />`)).toEqual([])
  })

  it('allows content spacing and externally scrolling virtual lists', () => {
    const source = 'import { DynamicVirtualList } from "@renderer/components/VirtualList";'
    expect(lint(`${source}<DynamicVirtualList contentProps={{style: {padding: 12}}} />`)).toEqual([])
    expect(lint(`${source}<DynamicVirtualList externalScrollElement={viewport} className="px-3" />`)).toEqual([])
    expect(lint(`${source}<DynamicVirtualList externalScrollElement={undefined} className="px-3" />`)).toHaveLength(1)
    expect(
      lint(`${source}function Panel(DynamicVirtualList) { return <DynamicVirtualList className="p-3" /> }`)
    ).toEqual([])
  })
})

describe('Native scroll boundaries', () => {
  it('flags both nested native scrollers, including class helpers and variants', () => {
    expect(
      lint(
        'const cls = "max-h-60 overflow-auto"; <div className={cls}><pre className={cn(active && "md:overflow-y-scroll!")} /></div>'
      )
    ).toHaveLength(2)
    expect(lint('<section className="[overflow-y:auto]" />')).toHaveLength(1)
  })

  it('follows inline styles and spreads', () => {
    expect(lint('const props = {style: {overflowY: "auto"}}; <div {...props} />')).toHaveLength(1)
    expect(lint('<ul style={{overflow: active ? "scroll" : "hidden"}} />')).toHaveLength(1)
  })

  it('allows editor surfaces, horizontal code overflow and shared components', () => {
    expect(
      lint(
        named +
          '<><textarea className="overflow-auto"/><div contentEditable className="overflow-y-auto"/><pre className="overflow-x-auto"/><div className="overflow-hidden [&_pre]:overflow-auto"/><ScrollArea className="max-h-60" /></>'
      )
    ).toEqual([])
    expect(lint('<div contentEditable={false} className="overflow-y-auto" />')).toHaveLength(1)
  })
})
