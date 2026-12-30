import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createLocalAgentSkillsServer } from '../localAgentSkillsServer'

describe('createLocalAgentSkillsServer', () => {
  let root: string
  let skillDir: string
  let outsideFile: string
  let client: Client

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-local-skills-'))
    skillDir = path.join(root, 'react-review')
    await fs.mkdir(path.join(skillDir, 'references'), { recursive: true })
    await fs.writeFile(path.join(skillDir, 'SKILL.md'), '# React Review\nCheck hooks carefully.', 'utf8')
    await fs.writeFile(path.join(skillDir, 'references', 'checklist.md'), '- Avoid stale closures', 'utf8')
    outsideFile = path.join(root, 'secret.txt')
    await fs.writeFile(outsideFile, 'top-secret', 'utf8')
    await fs.symlink(outsideFile, path.join(skillDir, 'escape.txt'))

    const server = createLocalAgentSkillsServer([
      {
        id: 'skill-1',
        name: 'React Review',
        folderName: 'react-review',
        description: 'Reviews React hooks and state.',
        directory: skillDir
      }
    ])
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    client = new Client({ name: 'test-client', version: '1.0.0' })
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  })

  afterEach(async () => {
    await client.close()
    await fs.rm(root, { recursive: true, force: true })
  })

  it('lists attached skills and reads SKILL.md with supporting files', async () => {
    const listed = await client.callTool({ name: 'list_skills', arguments: {} })
    const listText = (listed.content as Array<{ text: string }>)[0].text
    expect(JSON.parse(listText)).toEqual([
      { name: 'React Review', folderName: 'react-review', description: 'Reviews React hooks and state.' }
    ])

    const read = await client.callTool({ name: 'read_skill', arguments: { name: 'react-review' } })
    const payload = JSON.parse((read.content as Array<{ text: string }>)[0].text)
    expect(payload.content).toContain('# React Review')
    expect(payload.files).toContain('SKILL.md')
    expect(payload.files).toContain('references/checklist.md')
  })

  it('reads contained supporting files and rejects traversal and symlink escapes', async () => {
    const validFile = await client.callTool({
      name: 'read_skill_file',
      arguments: { name: 'React Review', path: 'references/checklist.md' }
    })
    expect(validFile.isError).not.toBe(true)
    expect((validFile.content as Array<{ text: string }>)[0].text).toBe('- Avoid stale closures')

    const traversal = await client.callTool({
      name: 'read_skill_file',
      arguments: { name: 'React Review', path: '../secret.txt' }
    })
    expect(traversal.isError).toBe(true)

    const symlinkEscape = await client.callTool({
      name: 'read_skill_file',
      arguments: { name: 'React Review', path: 'escape.txt' }
    })
    expect(symlinkEscape.isError).toBe(true)
  })

  it('rejects symlinked SKILL.md escapes, binary files, and oversized files with structured errors', async () => {
    await fs.writeFile(path.join(skillDir, 'binary.bin'), Buffer.from([0xff, 0xfe, 0x00, 0x80]))
    await fs.writeFile(path.join(skillDir, 'huge.md'), 'x'.repeat(300 * 1024), 'utf8')

    const binaryResult = await client.callTool({
      name: 'read_skill_file',
      arguments: { name: 'React Review', path: 'binary.bin' }
    })
    expect(binaryResult.isError).toBe(true)
    expect((binaryResult.content as Array<{ text: string }>)[0].text).toMatch(/UTF-8/)

    const hugeResult = await client.callTool({
      name: 'read_skill_file',
      arguments: { name: 'React Review', path: 'huge.md' }
    })
    expect(hugeResult.isError).toBe(true)
    expect((hugeResult.content as Array<{ text: string }>)[0].text).toMatch(/exceeds maximum size/)

    await fs.rm(path.join(skillDir, 'SKILL.md'))
    await fs.symlink(outsideFile, path.join(skillDir, 'SKILL.md'))
    const escapedSkillMd = await client.callTool({
      name: 'read_skill',
      arguments: { name: 'React Review' }
    })
    expect(escapedSkillMd.isError).toBe(true)
    expect((escapedSkillMd.content as Array<{ text: string }>)[0].text).toMatch(/escapes skill directory/)
  })
})
