import { describe, expect, it } from 'vitest'

import { readObjects } from '../readAnswer'

const first = { section: 'decisions', text: 'With "quotes", {braces} and \\', sources: [1] }
const second = { section: 'tasks', text: 'Second', sources: [2] }
const both = [first, second].map((point) => JSON.stringify(point))

describe('readObjects', () => {
  it.each([
    ['one line each', both.join('\n')],
    ['a code block with text around it', `Here they are:\n\`\`\`json\n${both.join('\n')}\n\`\`\`\nDone.`],
    ['a list', `[${both.join(',\n')}]`],
    ['a larger object', JSON.stringify({ minutes: { points: [first, second] } }, null, 2)],
    ['one line without a break', both.join(' ')],
    ['braces that are never closed', `{{{ ${both.join('\n')} {`]
  ])('finds the points in %s', (_, answer) => {
    expect(readObjects(answer)).toEqual({ objects: [first, second], unreadable: [] })
  })

  it('keeps complete points and names those that cannot be read', () => {
    const broken = '{"section":"decisions","text":"He said "yes"","sources":[3]}'
    const cutOff = '{"section":"tasks","text":"This was cut o'
    const answer = [both[0], broken, both[1], cutOff].join('\n')
    expect(readObjects(answer)).toEqual({ objects: [first, second], unreadable: [broken, cutOff] })
  })

  it('finds nothing in an answer without points', () => {
    expect(readObjects('I cannot help with {that}. {"note":1}')).toEqual({ objects: [], unreadable: [] })
  })

  it('reads a very long answer without a closing brace in a short time', () => {
    const start = performance.now()
    readObjects('{"'.repeat(50_000))
    expect(performance.now() - start).toBeLessThan(2_000)
  })
})
