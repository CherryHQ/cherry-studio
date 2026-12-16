import { describe, expect, it } from 'vitest'

import { lintFixture } from '../lint/__tests__/lint-fixture'

function diagnostics(code: string, file = 'ModelService.ts') {
  return lintFixture(code, `src/main/data/services/${file}`).filter(
    ({ ruleId }) => ruleId === 'tx-boundary/no-ambient-db-in-tx'
  )
}

describe('transaction boundary lint gate', () => {
  it('blocks a global database lookup in a transaction method as an error', () => {
    const messages = diagnostics(`
      class ModelService {
        findByIdTx(tx, id) { return application.get('DbService').getDb().select(id) }
      }
    `)
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ severity: 'error', message: expect.stringContaining('depends on DbService') })
      ])
    )
  })

  it('blocks transaction escape through multiple same-class helpers', () => {
    const messages = diagnostics(`
      class ModelService {
        findByIdTx(tx, id) { return this.enrich(id) }
        enrich(id) { return this.lookup(id) }
        lookup(id) { return providerRegistryService.lookupModel('provider', id) }
      }
    `)
    expect(messages).toEqual([
      expect.objectContaining({ severity: 'error', message: expect.stringContaining('Use a `*Tx` method'), line: 5 })
    ])
  })

  it('blocks global database access through a same-class getter', () => {
    const messages = diagnostics(`
      class ModelService {
        get db() { return application.get('DbService').getDb() }
        findByIdTx(tx, id) { return this.db.select(id) }
      }
    `)
    expect(
      messages.some((message) => message.severity === 'error' && message.message.includes('depends on DbService'))
    ).toBe(true)
  })

  it('checks callbacks in a helper reached from a transaction', () => {
    const messages = diagnostics(`
      class ModelService {
        listTx(tx, ids) { return this.enrich(ids) }
        enrich(ids) { return ids.map(id => providerService.getByProviderId(id)) }
      }
    `)
    expect(messages).toEqual([
      expect.objectContaining({ severity: 'error', message: expect.stringContaining('Use a `*Tx` method') })
    ])
  })

  it('allows caller-owned reads followed by explicit-context resolution', () => {
    expect(
      diagnostics(`
      class ModelService {
        findByIdTx(tx, id) {
          const context = providerService.getReasoningContextsByProviderIdsTx(tx, [id]).get(id)
          return this.enrich(context, id)
        }
        enrich(context, id) { return [providerRegistryService.resolveModel(context, id), providerRegistryService.resolveReasoningProfile(context, model)] }
      }
    `)
    ).toEqual([])
  })

  it.each(['resolveModel', 'resolveReasoningProfile'])('blocks ambient lookup behind %s', (method) => {
    const messages = diagnostics(
      `
      class ProviderRegistryService {
        ${method}(context, id) { return this.getContext(context.id) }
        getContext(id) { return getDataService('ProviderService').getByProviderId(id) }
      }
    `,
      'ProviderRegistryService.ts'
    )
    expect(messages).toEqual([
      expect.objectContaining({
        severity: 'error',
        message: expect.stringContaining('without looking up another data service')
      })
    ])
  })

  it('permits the runtime convenience wrapper to acquire provider context', () => {
    expect(
      diagnostics(
        `
      class ProviderRegistryService {
        lookupModel(id) { return this.getContext(id) }
        getContext(id) { return getDataService('ProviderService').getByProviderId(id) }
        resolveModel(context, id) { return { context, id } }
      }
    `,
        'ProviderRegistryService.ts'
      )
    ).toEqual([])
  })

  it('handles recursive helpers without confusing methods on another class', () => {
    expect(
      diagnostics(`
      class ModelService {
        listTx(tx, rows) { return this.enrich(rows) }
        enrich(rows) { return rows.length ? this.enrich(rows.slice(1)) : rows }
      }
      class OtherService {
        enrich() { return application.get('DbService').getDb() }
      }
    `)
    ).toEqual([])
  })
})
