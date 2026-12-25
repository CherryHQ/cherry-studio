import { describe, expect, it } from 'vitest'

import { lintSources } from './lint-fixture'

function boundaryErrors(files: Record<string, string>) {
  return lintSources(files, { denyWarnings: true }).diagnostics.filter((d) => d.code.startsWith('composer-boundaries('))
}

describe('composer-boundaries lint rules', () => {
  it('rejects drilling volatile and business-entity props into composer slots and variants', () => {
    const bad = `
export function BadPage({ messages, contextUsage, localView, topic, chatTarget, providerQuotaExhausted, session }: any) {
  return (
    <>
      <ChatComposerSlot contextUsage={contextUsage} topic={topic} chatTarget={chatTarget} />
      <AgentComposerSlot messages={messages} session={session} providerQuotaExhausted={providerQuotaExhausted} />
      <AgentComposer localView={localView} />
    </>
  )
}
`
    const good = `
export function GoodPage({ topicId, assistantId, sessionId, agentId }: any) {
  return (
    <>
      <ChatComposerSlot topicId={topicId} assistantId={assistantId} />
      <AgentComposerSlot sessionId={sessionId} agentId={agentId} />
    </>
  )
}
`
    const errors = boundaryErrors({
      'src/renderer/pages/home/BadPage.tsx': bad,
      'src/renderer/pages/home/GoodPage.tsx': good
    })

    expect(errors.map((d) => [d.filename, d.code, d.line])).toEqual([
      ['src/renderer/pages/home/BadPage.tsx', 'composer-boundaries(no-volatile-composer-props)', 5],
      ['src/renderer/pages/home/BadPage.tsx', 'composer-boundaries(no-volatile-composer-props)', 5],
      ['src/renderer/pages/home/BadPage.tsx', 'composer-boundaries(no-volatile-composer-props)', 5],
      ['src/renderer/pages/home/BadPage.tsx', 'composer-boundaries(no-volatile-composer-props)', 6],
      ['src/renderer/pages/home/BadPage.tsx', 'composer-boundaries(no-volatile-composer-props)', 6],
      ['src/renderer/pages/home/BadPage.tsx', 'composer-boundaries(no-volatile-composer-props)', 6],
      ['src/renderer/pages/home/BadPage.tsx', 'composer-boundaries(no-volatile-composer-props)', 7]
    ])
  })

  it('rejects inline functions on ComposerSurface render props', () => {
    const bad = `
export function BadComposer({ above }: any) {
  return (
    <ComposerSurface
      sendAccessory={() => null}
      renderAboveControls={above ? () => above : undefined}
    />
  )
}
`
    const good = `
export function GoodComposer({ sendAccessory, renderAboveControls }: any) {
  return <ComposerSurface sendAccessory={sendAccessory} renderAboveControls={renderAboveControls} />
}
`
    const errors = boundaryErrors({
      'src/renderer/components/composer/variants/BadComposer.tsx': bad,
      'src/renderer/components/composer/variants/GoodComposer.tsx': good
    })

    expect(errors.map((d) => [d.filename, d.code, d.line])).toEqual([
      [
        'src/renderer/components/composer/variants/BadComposer.tsx',
        'composer-boundaries(no-inline-surface-render-props)',
        5
      ],
      [
        'src/renderer/components/composer/variants/BadComposer.tsx',
        'composer-boundaries(no-inline-surface-render-props)',
        6
      ]
    ])
  })

  it('rejects inline functions, objects, and arrays passed to memoized slots', () => {
    const bad = `
export function BadHost({ topicId }: any) {
  return (
    <ChatComposerSlot
      topicId={topicId}
      onSend={() => {}}
      composerContext={{ overrides: [] }}
      extraItems={[]}
    />
  )
}
`
    const good = `
export function GoodHost({ topicId, onSend, composerContext }: any) {
  return (
    <ChatComposerSlot
      topicId={topicId}
      onSend={onSend}
      composerContext={composerContext}
    />
  )
}
`
    const errors = boundaryErrors({
      'src/renderer/pages/home/BadHost.tsx': bad,
      'src/renderer/pages/home/GoodHost.tsx': good
    })

    expect(errors.map((d) => [d.filename, d.code, d.line])).toEqual([
      ['src/renderer/pages/home/BadHost.tsx', 'composer-boundaries(no-memo-defeated-props)', 6],
      ['src/renderer/pages/home/BadHost.tsx', 'composer-boundaries(no-memo-defeated-props)', 7],
      ['src/renderer/pages/home/BadHost.tsx', 'composer-boundaries(no-memo-defeated-props)', 8]
    ])
  })

  it('rejects whole-snapshot volatile hooks in composer shells while allowing leaf islands', () => {
    const badAndGood = `
function LeafIsland({ sessionId }: { sessionId: string }) {
  return useLocalAgentSessionInfo(sessionId, true)
}
const AgentComposerInner = ({ sessionId }: { sessionId: string }) => {
  const view = useLocalAgentSessionInfo(sessionId, true)
  const receipt = useCherryCloudReceipt(true)
  return [LeafIsland, view, receipt]
}
export { AgentComposerInner }
`
    const errors = boundaryErrors({
      'src/renderer/components/composer/variants/AgentComposer.tsx': badAndGood
    })

    expect(errors.map((d) => [d.code, d.line])).toEqual([
      ['composer-boundaries(no-unselected-volatile-subscriptions)', 6],
      ['composer-boundaries(no-unselected-volatile-subscriptions)', 7]
    ])
  })
})
