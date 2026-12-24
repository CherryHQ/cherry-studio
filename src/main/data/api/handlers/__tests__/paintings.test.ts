import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  listPaintingsMock,
  createPaintingMock,
  getPaintingByIdMock,
  updatePaintingMock,
  deletePaintingMock,
  restorePaintingMock,
  reorderPaintingMock,
  reorderPaintingBatchMock
} = vi.hoisted(() => ({
  listPaintingsMock: vi.fn(),
  createPaintingMock: vi.fn(),
  getPaintingByIdMock: vi.fn(),
  updatePaintingMock: vi.fn(),
  deletePaintingMock: vi.fn(),
  restorePaintingMock: vi.fn(),
  reorderPaintingMock: vi.fn(),
  reorderPaintingBatchMock: vi.fn()
}))

vi.mock('@data/services/PaintingService', () => ({
  paintingService: {
    list: listPaintingsMock,
    create: createPaintingMock,
    getById: getPaintingByIdMock,
    update: updatePaintingMock,
    delete: deletePaintingMock,
    restore: restorePaintingMock,
    reorder: reorderPaintingMock,
    reorderBatch: reorderPaintingBatchMock
  }
}))

import { PAINTINGS_MAX_LIMIT } from '@shared/data/api/schemas/paintings'

import { paintingHandlers } from '../paintings'

describe('paintingHandlers', () => {
  const legacyParentFieldKey = ['parent', 'Id'].join('')

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('rejects invalid list query before calling the service', async () => {
    await expect(
      paintingHandlers['/paintings'].GET({
        query: {
          limit: PAINTINGS_MAX_LIMIT + 1
        }
      })
    ).rejects.toHaveProperty('name', 'ZodError')

    expect(listPaintingsMock).not.toHaveBeenCalled()
  })

  it('rejects the legacy parent field and invalid mediaType payloads before calling the service', async () => {
    await expect(
      paintingHandlers['/paintings'].GET({
        query: {
          [legacyParentFieldKey]: 'painting-parent'
        }
      })
    ).rejects.toHaveProperty('name', 'ZodError')

    await expect(
      paintingHandlers['/paintings'].POST({
        body: {
          providerId: 'aihubmix',
          mode: 'generate',
          mediaType: 'audio'
        }
      } as never)
    ).rejects.toHaveProperty('name', 'ZodError')

    await expect(
      paintingHandlers['/paintings'].POST({
        body: {
          providerId: 'aihubmix',
          mode: 'generate',
          [legacyParentFieldKey]: null
        }
      } as never)
    ).rejects.toHaveProperty('name', 'ZodError')

    await expect(
      paintingHandlers['/paintings/:id'].PATCH({
        params: { id: 'painting-1' },
        body: {
          [legacyParentFieldKey]: null
        }
      })
    ).rejects.toHaveProperty('name', 'ZodError')

    expect(listPaintingsMock).not.toHaveBeenCalled()
    expect(createPaintingMock).not.toHaveBeenCalled()
    expect(updatePaintingMock).not.toHaveBeenCalled()
  })

  it('parses create and order payloads before delegating', async () => {
    createPaintingMock.mockResolvedValueOnce({ id: 'painting-1' })
    reorderPaintingMock.mockResolvedValueOnce(undefined)
    reorderPaintingBatchMock.mockResolvedValueOnce(undefined)

    await paintingHandlers['/paintings'].POST({
      body: {
        providerId: '  aihubmix  ',
        prompt: 'hello',
        files: { output: [], input: [] }
      }
    })

    await paintingHandlers['/paintings/:id/order'].PATCH({
      params: { id: 'painting-2' },
      body: { after: 'painting-1' }
    })

    await paintingHandlers['/paintings/order:batch'].PATCH({
      body: {
        moves: [
          { id: 'painting-2', anchor: { position: 'first' } },
          { id: 'painting-1', anchor: { after: 'painting-2' } }
        ]
      }
    } as never)

    expect(createPaintingMock).toHaveBeenCalledWith({
      providerId: 'aihubmix',
      prompt: 'hello',
      files: { output: [], input: [] }
    })
    expect(reorderPaintingMock).toHaveBeenCalledWith('painting-2', { after: 'painting-1' })
    expect(reorderPaintingBatchMock).toHaveBeenCalledWith([
      { id: 'painting-2', anchor: { position: 'first' } },
      { id: 'painting-1', anchor: { after: 'painting-2' } }
    ])
  })

  it('forwards an explicit requestedSize reset on PATCH', async () => {
    await paintingHandlers['/paintings/:id'].PATCH({
      params: { id: 'painting-1' },
      body: { requestedSize: null }
    })

    expect(updatePaintingMock).toHaveBeenCalledWith('painting-1', { requestedSize: null })
  })

  it.each(['  ', 123])('rejects invalid requestedSize %j on PATCH', async (requestedSize) => {
    await expect(
      paintingHandlers['/paintings/:id'].PATCH({
        params: { id: 'painting-1' },
        body: { requestedSize } as never
      })
    ).rejects.toHaveProperty('name', 'ZodError')
    expect(updatePaintingMock).not.toHaveBeenCalled()
  })

  it('delegates get, patch, and delete by id', async () => {
    getPaintingByIdMock.mockResolvedValueOnce({ id: 'painting-1' })
    updatePaintingMock.mockResolvedValueOnce({ id: 'painting-1', prompt: 'updated' })
    deletePaintingMock.mockResolvedValueOnce(undefined)

    await expect(paintingHandlers['/paintings/:id'].GET({ params: { id: 'painting-1' } })).resolves.toEqual({
      id: 'painting-1'
    })
    await expect(
      paintingHandlers['/paintings/:id'].PATCH({
        params: { id: 'painting-1' },
        body: { prompt: 'updated', requestedSize: ' 1792x1024 ' }
      })
    ).resolves.toEqual({
      id: 'painting-1',
      prompt: 'updated'
    })
    await expect(
      paintingHandlers['/paintings/:id'].DELETE({
        params: { id: 'painting-1' }
      })
    ).resolves.toBeUndefined()

    expect(getPaintingByIdMock).toHaveBeenCalledWith('painting-1')
    expect(updatePaintingMock).toHaveBeenCalledWith('painting-1', { prompt: 'updated', requestedSize: '1792x1024' })
    expect(deletePaintingMock).toHaveBeenCalledWith('painting-1', {})
  })

  it('forwards inTrash to the service on list', async () => {
    listPaintingsMock.mockResolvedValueOnce({ items: [], total: 0, nextCursor: undefined })

    await paintingHandlers['/paintings'].GET({ query: { inTrash: true, limit: 5 } })

    expect(listPaintingsMock).toHaveBeenCalledWith({
      inTrash: true,
      limit: 5
    })
  })

  it('parses the delete query and forwards permanent', async () => {
    deletePaintingMock.mockReturnValue(undefined)

    await paintingHandlers['/paintings/:id'].DELETE({
      params: { id: 'painting-1' },
      query: { permanent: true }
    })

    expect(deletePaintingMock).toHaveBeenCalledWith('painting-1', { permanent: true })
  })

  it('rejects an invalid delete query before calling the service', async () => {
    await expect(
      paintingHandlers['/paintings/:id'].DELETE({
        params: { id: 'painting-1' },
        query: { permanent: 'yes' } as never
      })
    ).rejects.toHaveProperty('name', 'ZodError')

    await expect(
      paintingHandlers['/paintings/:id'].DELETE({
        params: { id: 'painting-1' },
        query: { cascade: true } as never
      })
    ).rejects.toHaveProperty('name', 'ZodError')

    expect(deletePaintingMock).not.toHaveBeenCalled()
  })

  it('delegates restore by id', async () => {
    restorePaintingMock.mockReturnValueOnce({ id: 'painting-1' })

    await expect(paintingHandlers['/paintings/:id/restore'].POST({ params: { id: 'painting-1' } })).resolves.toEqual({
      id: 'painting-1'
    })

    expect(restorePaintingMock).toHaveBeenCalledWith('painting-1')
  })
})
