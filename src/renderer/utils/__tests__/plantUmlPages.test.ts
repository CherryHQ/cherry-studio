import { describe, expect, it } from 'vitest'

import { splitPlantUmlPages, splitPlantUmlPageSources } from '../plantUmlPages'

describe('splitPlantUmlPages', () => {
  it('returns a single-page source unchanged', () => {
    const source = '@startuml\nAlice -> Bob: Hello\n@enduml'
    expect(splitPlantUmlPages(source)).toEqual([source])
  })

  it('returns sources without an @start/@end wrapper unchanged', () => {
    const source = 'Alice -> Bob: Hello\nnewpage\nAlice -> Bob: Again'
    expect(splitPlantUmlPages(source)).toEqual([source])
  })

  it('keeps separate diagrams in order even without newpage', () => {
    const first = '@startuml checkout\r\nCustomer -> Shop: Place order\r\n@enduml'
    const next = '@startuml delivery\r\nShop -> Courier: Dispatch order\r\n@enduml'
    expect(splitPlantUmlPages(`${first}\r\n\r\n  ${next}`)).toEqual([first, next])
  })

  it('splits a multi-page sequence diagram into one source per page', () => {
    const source = '@startuml\nAlice -> Bob: First page\nnewpage\nAlice -> Bob: Second page\n@enduml'
    expect(splitPlantUmlPages(source)).toEqual([
      '@startuml\nAlice -> Bob: First page\n@enduml',
      '@startuml\nAlice -> Bob: Second page\n@enduml'
    ])
  })

  it('keeps every page when there are multiple newpage separators', () => {
    const source = '@startuml\nA\nnewpage\nB\nnewpage\nC\n@enduml'
    expect(splitPlantUmlPages(source)).toEqual([
      '@startuml\nA\n@enduml',
      '@startuml\nB\n@enduml',
      '@startuml\nC\n@enduml'
    ])
  })

  it('matches newpage case-insensitively and ignores a trailing page title', () => {
    const source = '@startuml\nA\nNEWPAGE Second page\nB\n@enduml'
    expect(splitPlantUmlPages(source)).toEqual(['@startuml\nA\n@enduml', '@startuml\nB\n@enduml'])
  })

  it('splits pages when newpage is indented with Unicode whitespace', () => {
    const source = '@startuml\nA\n\u00A0newpage\nB\n@enduml'
    expect(splitPlantUmlPages(source)).toEqual(['@startuml\nA\n@enduml', '@startuml\nB\n@enduml'])
  })

  it('strips a comment prefix activated by @unpause when splitting pages', () => {
    const source = [
      '@startuml',
      'Alice -> Bob: First page',
      '@pause',
      "/' ignored",
      '/// @unpause',
      '/// newpage',
      '/// Bob -> Alice: Second page',
      '/// @enduml'
    ].join('\n')
    expect(splitPlantUmlPages(source)).toEqual([
      "@startuml\nAlice -> Bob: First page\n@pause\n/' ignored\n/// @unpause\n@enduml",
      '@startuml\nBob -> Alice: Second page\n@enduml'
    ])
  })

  it('drops empty pages from consecutive or trailing separators', () => {
    const source = '@startuml\nA\nnewpage\nnewpage\n@enduml'
    expect(splitPlantUmlPages(source)).toEqual(['@startuml\nA\n@enduml'])
  })

  it('preserves arguments on the @start directive', () => {
    const source = '@startuml my-diagram\nA\nnewpage\nB\n@enduml'
    expect(splitPlantUmlPages(source)).toEqual(['@startuml my-diagram\nA\n@enduml', '@startuml my-diagram\nB\n@enduml'])
  })

  it('keeps interstitial comment lines from ending a backslash continuation', () => {
    const source = [
      '@startuml',
      'Alice -> Bob: first \\',
      "' interstitial comment",
      '@pause',
      'newpage',
      'Bob -> Alice: second',
      '@enduml'
    ].join('\n')
    expect(splitPlantUmlPages(source)).toEqual([
      "@startuml\nAlice -> Bob: first \\\n' interstitial comment\n@pause\n@enduml",
      '@startuml\nBob -> Alice: second\n@enduml'
    ])
  })

  it('uses ASCII trim semantics for comment lines and block-comment tails during continuations', () => {
    for (const line of ["\u00A0' c", "\u00A0/' c '/", "\u2003/' c '/", "/' c '/\u00A0", "/' c '/\u2003"]) {
      const source = ['@startuml', 'Alice -> Bob: first \\', line, 'newpage', 'Bob -> Alice: second', '@enduml'].join(
        '\n'
      )
      expect(splitPlantUmlPages(source)).toEqual([
        `@startuml\nAlice -> Bob: first \\\n${line}\n@enduml`,
        '@startuml\nBob -> Alice: second\n@enduml'
      ])
    }
  })

  it('starts a backslash continuation from a quote comment ending in a single backslash', () => {
    const withBackslash = [
      '@startuml',
      'Alice -> Bob: first',
      "' comment \\",
      '@pause',
      'newpage',
      'Bob -> Alice: second',
      '@enduml'
    ].join('\n')
    expect(splitPlantUmlPages(withBackslash)).toEqual([
      "@startuml\nAlice -> Bob: first\n' comment \\\n@pause\n@enduml",
      '@startuml\nBob -> Alice: second\n@enduml'
    ])

    const withoutBackslash = withBackslash.replace("' comment \\", "' comment")
    expect(splitPlantUmlPages(withoutBackslash)).toEqual([withoutBackslash])

    const withDoubleBackslash = withBackslash.replace("' comment \\", "' comment \\\\")
    expect(splitPlantUmlPages(withDoubleBackslash)).toEqual([withDoubleBackslash])
  })

  it('does not treat non-breaking-space-prefixed directives as structural pause directives', () => {
    const source = [
      '@startuml',
      'note over Alice',
      '\u00A0@pause',
      'end note',
      'newpage',
      'Bob -> Alice: second',
      '@enduml'
    ].join('\n')
    expect(splitPlantUmlPages(source)).toEqual([
      '@startuml\nnote over Alice\n\u00A0@pause\nend note\n@enduml',
      '@startuml\nBob -> Alice: second\n@enduml'
    ])
  })

  it('maps lines back to the original source across diagrams and newpage splits', () => {
    const source = [
      '@startuml',
      'Alice -> Bob: First',
      '@enduml',
      '',
      '@startuml',
      '!include <awslib/AWSCommon>',
      'Alice -> Bob',
      '@enduml'
    ].join('\n')
    expect(splitPlantUmlPageSources(source).map((page) => page.lineNumbers)).toEqual([
      [1, 2, 3],
      [5, 6, 7, 8]
    ])

    const paged = ['@startuml', 'Alice -> Bob: First', 'newpage', '!include <awslib/AWSCommon>', '@enduml'].join('\n')
    expect(splitPlantUmlPageSources(paged).map((page) => page.lineNumbers)).toEqual([
      [1, 2, 5],
      [1, 4, 5]
    ])
  })
})
