import type { ToolExecutionOptions } from '@ai-sdk/provider-utils'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { fileEntryTable } from '@data/db/schemas/file'
import { artifactService } from '@data/services/ArtifactService'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'

import { createGenerateImageToolEntry } from '../PaintingTool'

const IMAGE_ID = '019606a0-0000-7000-8000-000000000001'
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
const IMAGE_SIZE = Buffer.from(PNG_BASE64, 'base64').length
const GENERATED_IMAGE = { id: IMAGE_ID, name: 'cover.png', metadata: { format: 'png', frameCount: 1 } }

describe('generate_image in an Agent session', () => {
  const dbh = setupTestDatabase()
  const generateImage = vi.fn()

  afterEach(() => MockApplicationUtils.resetServices())

  async function generateIn(topicId: string) {
    MockApplicationUtils.setService('AiService', { generateImage })
    MockApplicationUtils.setService('FileManager', {
      read: vi.fn().mockResolvedValue({ content: PNG_BASE64, mime: 'image/png' })
    })
    generateImage.mockResolvedValue({ files: [{ id: IMAGE_ID, name: 'cover.png' }] })
    const tool = createGenerateImageToolEntry().buildTool!({
      mcpToolIds: new Set(),
      paintingModel: { uniqueModelId: 'openai::gpt-image-1', support: null }
    })!
    const options: ToolExecutionOptions = {
      toolCallId: 'call-1',
      messages: [],
      experimental_context: { requestId: 'request-1', topicId }
    }
    return tool.execute!({ prompt: 'a cover' }, options)
  }

  function seed() {
    dbh.db
      .insert(agentTable)
      .values({ id: 'writer', type: 'default', name: 'Writer', instructions: '', orderKey: 'a' })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-1', name: 'Workspace', path: '/tmp/ws-1', type: 'user', orderKey: 'a' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'session-1', name: 'Launch post', agentId: 'writer', workspaceId: 'ws-1', orderKey: 'a' })
      .run()
    dbh.db
      .insert(fileEntryTable)
      .values({
        id: IMAGE_ID,
        origin: 'internal',
        name: 'cover',
        ext: 'png',
        size: IMAGE_SIZE,
        createdAt: 1,
        updatedAt: 1
      })
      .run()
  }

  it("adds the generated image to the Agent's outputs", async () => {
    seed()

    const output = await generateIn(buildAgentSessionTopicId('session-1'))

    expect(output).toEqual([GENERATED_IMAGE])
    expect(artifactService.list({ agentId: 'writer' }).items).toEqual([
      expect.objectContaining({
        fileEntryId: IMAGE_ID,
        title: 'cover.png',
        kind: 'media',
        size: IMAGE_SIZE,
        sourceName: 'Launch post'
      })
    ])
  })

  it('returns the image even when the session is not stored', async () => {
    seed()

    await expect(generateIn(buildAgentSessionTopicId('temporary-session'))).resolves.toEqual([GENERATED_IMAGE])
    expect(artifactService.list({ agentId: 'writer' }).counts.all).toBe(0)
  })
})
