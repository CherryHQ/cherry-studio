import { describe, expect, it } from 'vitest'

import { narrowKnowledgeJobInput } from '../jobInput'

describe('narrowKnowledgeJobInput', () => {
  it('accepts item job snapshots', () => {
    expect(
      narrowKnowledgeJobInput({
        type: 'knowledge.index-documents',
        input: { baseId: 'kb-1', itemId: 'note-1' }
      })
    ).toEqual({
      type: 'knowledge.index-documents',
      input: {
        baseId: 'kb-1',
        itemId: 'note-1'
      }
    })
  })

  it('accepts file-processing check job snapshots', () => {
    expect(
      narrowKnowledgeJobInput({
        type: 'knowledge.check-file-processing-result',
        input: {
          baseId: 'kb-1',
          itemId: 'file-1',
          fileProcessingTaskId: 'fp-task-1',
          processedRelativePath: 'source.md'
        }
      })
    ).toEqual({
      type: 'knowledge.check-file-processing-result',
      input: {
        baseId: 'kb-1',
        itemId: 'file-1',
        fileProcessingTaskId: 'fp-task-1',
        processedRelativePath: 'source.md'
      }
    })
  })

  it('accepts subtree job snapshots and preserves reindex force flags', () => {
    expect(
      narrowKnowledgeJobInput({ type: 'knowledge.reindex-subtree', input: { baseId: 'kb-1', rootItemIds: ['dir-1'] } })
    ).toEqual({
      type: 'knowledge.reindex-subtree',
      input: {
        baseId: 'kb-1',
        rootItemIds: ['dir-1']
      }
    })
    expect(
      narrowKnowledgeJobInput({
        type: 'knowledge.reindex-subtree',
        input: { baseId: 'kb-1', rootItemIds: ['file-1'], force: true }
      })
    ).toEqual({
      type: 'knowledge.reindex-subtree',
      input: {
        baseId: 'kb-1',
        rootItemIds: ['file-1'],
        force: true
      }
    })
    expect(
      narrowKnowledgeJobInput({
        type: 'knowledge.reindex-subtree',
        input: { baseId: 'kb-1', rootItemIds: ['file-1'], force: false }
      })
    ).toEqual({
      type: 'knowledge.reindex-subtree',
      input: {
        baseId: 'kb-1',
        rootItemIds: ['file-1'],
        force: false
      }
    })
  })

  it('rejects snapshots whose type and input shape disagree', () => {
    expect(
      narrowKnowledgeJobInput({ type: 'knowledge.index-documents', input: { baseId: 'kb-1', rootItemIds: ['dir-1'] } })
    ).toBeNull()
    expect(
      narrowKnowledgeJobInput({ type: 'knowledge.delete-subtree', input: { baseId: 'kb-1', itemId: 'note-1' } })
    ).toBeNull()
    expect(
      narrowKnowledgeJobInput({
        type: 'knowledge.check-file-processing-result',
        input: {
          baseId: 'kb-1',
          itemId: 'file-1',
          fileProcessingTaskId: 'fp-task-1'
        }
      })
    ).toBeNull()
  })

  it('rejects copy-sources snapshots whose copies are malformed', () => {
    expect(
      narrowKnowledgeJobInput({ type: 'knowledge.copy-sources', input: { baseId: 'kb-1', itemId: 'file-1' } })
    ).toBeNull()
    expect(
      narrowKnowledgeJobInput({
        type: 'knowledge.copy-sources',
        input: { baseId: 'kb-1', itemId: 'file-1', copies: [{ from: '/docs/a.pdf' }] }
      })
    ).toBeNull()
  })

  it('rejects index-documents snapshots with invalid payload fields', () => {
    expect(
      narrowKnowledgeJobInput({
        type: 'knowledge.index-documents',
        input: { baseId: 'kb-1' }
      })
    ).toBeNull()
  })

  it('rejects non-knowledge job snapshots', () => {
    expect(narrowKnowledgeJobInput({ type: 'other.job', input: { baseId: 'kb-1', itemId: 'note-1' } })).toBeNull()
    expect(
      narrowKnowledgeJobInput({ type: 'knowledge.reindex-subtree', input: { baseId: 'kb-1', rootItemIds: [1] } })
    ).toBeNull()
    expect(
      narrowKnowledgeJobInput({
        type: 'knowledge.reindex-subtree',
        input: { baseId: 'kb-1', rootItemIds: ['file-1'], force: 'yes' }
      })
    ).toBeNull()
    expect(narrowKnowledgeJobInput({ type: 'knowledge.prepare-root', input: null })).toBeNull()
  })
})
