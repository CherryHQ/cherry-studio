import { readChangelog } from '@cherrystudio/agent-plugin-format/listing'

const encode = (text: string) => new TextEncoder().encode(text)

describe('readChangelog ATX headings', () => {
  it('reads a version heading that closes with hashes', () => {
    const entries = readChangelog(encode('## 1.2.0 ##\n\nFixed the thing.\n\n## 1.1.0\n\nEarlier notes.\n'), '1.2.0')
    expect(entries).toEqual([
      { version: '1.2.0', notes: 'Fixed the thing.' },
      { version: '1.1.0', notes: 'Earlier notes.' }
    ])
  })

  it('still reads a plain version heading', () => {
    expect(readChangelog(encode('## 1.2.0\n\nFixed the thing.\n'), '1.2.0')).toEqual([
      { version: '1.2.0', notes: 'Fixed the thing.' }
    ])
  })
})
