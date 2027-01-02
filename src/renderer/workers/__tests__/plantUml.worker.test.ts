import { afterAll, describe, expect, it, vi } from 'vitest'

import type { PlantUmlRenderResponse } from '@renderer/workers/plantUml.worker'

let pendingResolve: ((response: PlantUmlRenderResponse) => void) | undefined
const host = {
  onmessage: null as ((event: MessageEvent<string>) => Promise<void> | void) | null,
  postMessage: (response: PlantUmlRenderResponse) => {
    const resolve = pendingResolve
    pendingResolve = undefined
    resolve?.(response)
  }
}

vi.stubGlobal('document', undefined)
vi.stubGlobal('self', host)
await import('../plantUml.worker')
afterAll(() => vi.unstubAllGlobals())

function renderInWorker(source: string): Promise<PlantUmlRenderResponse> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingResolve = undefined
      reject(new Error('PlantUML worker did not reply within 3000ms'))
    }, 3000)
    pendingResolve = (response) => {
      clearTimeout(timer)
      resolve(response)
    }
    void host.onmessage?.(new MessageEvent('message', { data: source }))
  })
}

const unbundledDiagram = `@startuml
!include <awslib/AWSCommon>
Alice -> Bob
@enduml`

const c4Diagram = (library: string, body: string) => `@startuml
!include <C4/${library}>
${body}
@enduml`

describe('plantUml.worker', () => {
  it.each(['newpage', '@enduml\n@startuml'])('renders both sides of %s after a pause', async (boundary) => {
    const result = await renderInWorker(`@startuml
Alice -> Bob: First page
@pause
/' ignored source text
newpage
@unpause
${boundary}
Bob -> Alice: Second page
@enduml`)
    expect(result).toEqual({ svgs: [expect.stringContaining('First page'), expect.stringContaining('Second page')] })
  })

  it('renders both pages when newpage is indented with a non-breaking space', async () => {
    const result = await renderInWorker(
      '@startuml\nAlice -> Bob: First page\n\u00A0newpage\nBob -> Alice: Second page\n@enduml'
    )
    expect(result).toEqual({ svgs: [expect.stringContaining('First page'), expect.stringContaining('Second page')] })
  })

  it.each([
    ['/// @unpause', 'newpage\nBob -> Alice: Second page\n@enduml'],
    ['/// @unpause', '/// newpage\n/// Bob -> Alice: Second page\n/// @enduml'],
    ['/// @unpause', '/// @enduml\n@startuml\nBob -> Alice: Second page\n@enduml'],
    ['<!-- @unpause -->', 'newpage\nBob -> Alice: Second page\n@enduml']
  ])('renders both outputs after comment-prefixed %s', async (unpauseLine, tail) => {
    const result = await renderInWorker(`@startuml
Alice -> Bob: First page
@pause
/' ignored source text
${unpauseLine}
${tail}`)
    expect(result).toEqual({ svgs: [expect.stringContaining('First page'), expect.stringContaining('Second page')] })
  })

  it.each(["/'\n@startuml draft\n'/", '@startuml draft'])('keeps the rendered diagram before %j', async (tail) => {
    const result = await renderInWorker(`@startuml\nAlice -> Bob: active\n@end\n${tail}`)
    expect(result).toEqual({ svgs: [expect.stringContaining('active')] })
  })

  it('preserves directive-like text in a continued message', async () => {
    const source = ['@startuml', 'Alice -> Bob: first \\', '@enduml \\', '@startuml second', '@enduml'].join('\r\n')
    expect(await renderInWorker(source)).toEqual({ svgs: [expect.stringContaining('first @enduml @startuml second')] })
  })

  it('keeps interstitial comments from ending a continuation before @pause and newpage', async () => {
    const source = [
      '@startuml',
      'Alice -> Bob: first \\',
      "' interstitial comment",
      '@pause',
      'newpage',
      'Bob -> Alice: second',
      '@enduml'
    ].join('\n')
    expect(await renderInWorker(source)).toEqual({
      svgs: [expect.stringContaining('first @pause'), expect.stringContaining('second')]
    })
  })

  it('starts a continuation from a quote comment ending in a single backslash', async () => {
    const withBackslash = [
      '@startuml',
      'Alice -> Bob: first',
      "' comment \\",
      '@pause',
      'newpage',
      'Bob -> Alice: second',
      '@enduml'
    ].join('\n')
    expect(await renderInWorker(withBackslash)).toEqual({
      svgs: [expect.stringContaining('first'), expect.stringContaining('second')]
    })

    const withoutBackslash = withBackslash.replace("' comment \\", "' comment")
    expect(await renderInWorker(withoutBackslash)).toEqual({
      svgs: [expect.stringContaining('first')]
    })
  })

  it.each(["/' comment '/", "  /' comment '/   "])(
    'keeps block comment line %j from ending a continuation before @pause',
    async (commentLine) => {
      const source = [
        '@startuml',
        'Alice -> Bob: first \\',
        commentLine,
        '@pause',
        'newpage',
        'Bob -> Alice: second',
        '@enduml'
      ].join('\n')
      expect(await renderInWorker(source)).toEqual({
        svgs: [expect.stringContaining('first @pause'), expect.stringContaining('second')]
      })
    }
  )

  it.each(["\u00A0' c", "\u00A0/' c '/", "\u2003/' c '/", "/' c '/\u00A0"])(
    'ends a continuation on non-ASCII-whitespace comment-like line %j before newpage',
    async (line) => {
      const source = ['@startuml', 'Alice -> Bob: first \\', line, 'newpage', 'Bob -> Alice: second', '@enduml'].join(
        '\n'
      )
      expect(await renderInWorker(source)).toEqual({
        svgs: [expect.stringContaining('first'), expect.stringContaining('second')]
      })
    }
  )

  it.each(['@pause', '\\pause', '!exit'])(
    'treats U+00A0-prefixed %s inside a note as literal text without suppressing newpage',
    async (directive) => {
      const source = [
        '@startuml',
        'note over Alice',
        `\u00A0${directive}`,
        'end note',
        'newpage',
        'Bob -> Alice: second',
        '@enduml'
      ].join('\n')
      expect(await renderInWorker(source)).toEqual({
        svgs: [expect.stringContaining(directive), expect.stringContaining('second')]
      })
    }
  )

  it('reports original source line numbers for errors in later diagrams', async () => {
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
    expect(await renderInWorker(source)).toEqual({ error: 'cannot include <awslib/AWSCommon>', line: 6 })
  })

  it('renders consecutive diagrams closed with bare @end in order', async () => {
    const source = '@startuml\nAlice -> Bob: First message\n@end\n@startuml\nBob -> Alice: Second message\n@end'
    expect(await renderInWorker(source)).toEqual({
      svgs: [expect.stringContaining('First message'), expect.stringContaining('Second message')]
    })
  })

  it('renders every page of consecutive diagrams with different wrappers', async () => {
    const result = await renderInWorker(`@startuml checkout
Customer -> Shop: Place order
newpage
Shop -> Courier: Dispatch order
@enduml

@startmindmap
* Delivery plan
** Shipped
@endmindmap`)
    expect(result).toEqual({
      svgs: [
        expect.stringContaining('Place order'),
        expect.stringContaining('Dispatch order'),
        expect.stringContaining('Shipped')
      ]
    })
  })

  it.each([
    ['', '#FFFFFF'],
    ['skinparam backgroundColor black', '#000000'],
    ['<style>\nroot {\nBackgroundColor #123456\n}\n</style>', '#123456']
  ])('renders the sequence diagram background from %j', async (setting, color) => {
    const result = await renderInWorker(
      `@startuml\n${setting}\nskinparam sequenceArrowColor white\nAlice -> Bob: Message\n@enduml`
    )

    expect(result).toEqual({ svgs: [expect.stringContaining(`background:${color};`)] })
  })

  it.each([
    ['C4_Context', 'Person(user, "End User")\nSystem(app, "Billing App")\nRel(user, app, "Pays invoices")'],
    ['C4_Container', 'Person(user, "End User")\nContainer(web, "Web UI", "React")\nRel(user, web, "Uses")'],
    [
      'C4_Component',
      'Component(api, "Invoice API", "Express")\nContainer(db, "Ledger DB", "SQLite")\nRel(api, db, "Reads")'
    ],
    ['C4_Dynamic', 'Person(user, "End User")\nContainer(web, "Web UI")\nRel(user, web, "Opens invoice")'],
    ['C4_Sequence', 'Person(user, "End User")\nContainer(web, "Web UI")\nRel(user, web, "Opens invoice")'],
    ['C4_Deployment', 'Deployment_Node(host, "Laptop") {\n  Container(web, "Web UI", "React")\n}']
  ])('renders diagrams that include <C4/%s> offline', async (library, body) => {
    const result = await renderInWorker(c4Diagram(library, body))

    expect(result).toEqual({ svgs: [expect.stringContaining('<svg')] })
    const [svg] = (result as { svgs: string[] }).svgs
    expect(svg).toMatch(/User|Invoice|Laptop/)
    expect(svg).not.toContain('deprecated')
  })

  it('still honors the documented unprefixed C4 switches', async () => {
    const render = async (switches: string) => {
      const result = await renderInWorker(
        `@startuml\n${switches}\n!include <C4/C4_Context>\nSystem(app, "Billing App")\n@enduml`
      )
      return (result as { svgs: string[] }).svgs[0]
    }

    expect(await render('')).not.toContain('rx="13"')
    expect(await render('!$ROUNDED_STYLE = 1')).toContain('rx="13"')
    expect(await render('!ROUNDED_STYLE = 1')).toContain('rx="13"')
  })

  it('renders a C4 diagram again after other libraries failed to load', async () => {
    await renderInWorker(unbundledDiagram)

    const result = await renderInWorker(c4Diagram('C4_Context', 'Person(user, "End User")'))
    expect(result).toEqual({ svgs: [expect.stringContaining('>User<')] })
  })

  it('fails repeated unbundled stdlib includes quickly without wedging subsequent renders', async () => {
    const first = await renderInWorker(unbundledDiagram)
    expect(first).toEqual({ error: 'cannot include <awslib/AWSCommon>', line: 2 })

    const second = await renderInWorker(unbundledDiagram)
    expect(second).toEqual({ error: 'cannot include <awslib/AWSCommon>', line: 2 })

    const sequence = await renderInWorker('@startuml\nAlice -> Bob: Hello\n@enduml')
    expect(sequence).toEqual({ svgs: [expect.stringContaining('<svg')] })
  })

  it('renders bundled themes and icons after an unbundled emoji request', async () => {
    const themed = await renderInWorker('@startuml\n!theme cerulean\nAlice -> Bob\n@enduml')
    expect(themed).toEqual({ svgs: [expect.stringContaining('<svg')] })

    const themedAgain = await renderInWorker('@startuml\n!theme cerulean\nAlice -> Bob\n@enduml')
    expect(themedAgain).toEqual({ svgs: [expect.stringContaining('<svg')] })

    const emoji = await renderInWorker('@startuml\nAlice -> Bob : <:smile:>\n@enduml')
    expect(emoji).toMatchObject({ error: expect.stringContaining('emoji.js') })

    const openiconic = await renderInWorker('@startuml\nAlice -> Bob : <&person>\n@enduml')
    expect(openiconic).toEqual({ svgs: [expect.stringContaining('<path')] })

    const graphvizClass = await renderInWorker('@startuml\nclass User {\n  +id: string\n}\n@enduml')
    expect(graphvizClass).toEqual({ svgs: [expect.stringContaining('<svg')] })
  })
})
