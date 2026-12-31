/** @jsxImportSource @cherrystudio/plugin-sdk/gen-ui */
import { PluginError } from '@cherrystudio/plugin-sdk'
import { genUi, ui } from '@cherrystudio/plugin-sdk/gen-ui'
import type { SurfaceCommandResult, SurfaceSnapshot } from '@cherrystudio/plugin-sdk/server'

import type { VcsProvider } from '../contract'
import { executeAction, quickActions, reviewRevision } from './actions'
import type { ChangesOverview } from './changesReader'
import { VCS_WORKING_SCOPE_ID } from './diffScopes'
import { GitCommandError } from './git'
import { surfaces } from './surfaces'

type Input = ChangesOverview & {
  locale: string
  workspacePath: string
  provider: VcsProvider
  mutate: <T>(path: string, operation: () => Promise<T>) => Promise<T>
  supportsSummaryRow?: boolean
}

function category(path: string) {
  if (/(^|\/)(__tests__|tests?|specs?|e2e)\/|[._-](test|spec)\.|(^|\/)test_/i.test(path)) return 'tests'
  if (/(^|\/)(docs?|documentation)\/|\.(mdx?|rst|adoc|txt)$|(^|\/)(readme|changelog|license)$/i.test(path))
    return 'docs'
  if (
    /\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|less|html?|py|rs|go|rb|php|java|kt|swift|[ch](pp)?|cs|dart|sql|sh|lua|scala|exs?|zig)$/i.test(
      path
    )
  )
    return 'code'
  return 'other'
}

function totals(files: ChangesOverview['files']) {
  const empty = () => ({ additions: 0, deletions: 0, count: 0 })
  const counts = { code: empty(), tests: empty(), docs: empty(), other: empty(), total: empty() }
  for (const file of files) {
    for (const group of [counts[category(file.path)], counts.total]) {
      group.count++
      group.additions += file.additions
      group.deletions += file.deletions
    }
  }
  return counts
}

export function changesSummary({
  locale,
  workspacePath,
  files,
  working,
  comparison,
  status,
  provider,
  mutate,
  supportsSummaryRow
}: Input): SurfaceSnapshot {
  const languages = surfaces.i18n!
  const labels = languages[locale.toLowerCase()] ?? languages['en-us']
  const t = (name: string, values: Record<string, string | number> = {}) =>
    (labels[name] ?? languages['en-us'][name] ?? name).replace(/{{(\w+)}}/g, (_, key) => String(values[key]))
  const { target, actions } = quickActions(status)
  const items = actions.filter((action) => !('titleKey' in action) || working.length)
  if (!files.length && !items.length && !status.hasConflicts) return { actions: [] }
  const sourceId = surfaces.versionControl!.diff!.id
  const revision = reviewRevision(workspacePath, status, working)
  const counts = totals(files)
  const { additions, deletions } = counts.total
  const title = t('changes.title')
  const base = comparison?.comparisonRef
    ? t('changes.scope.compare_ref', { ref: comparison.comparisonRef.label })
    : t('changes.scope.working')
  const label = title + ' ' + base + ' · ' + t('changes.summary', { count: files.length, additions, deletions })
  const hint = genUi(
    <ui.Stack gap="xs">
      {Object.entries(counts)
        .filter(([group, count]) => group === 'total' || count.count)
        .map(([group, values]) => (
          <ui.Stack key={group} direction="horizontal" gap="sm" align="center">
            <ui.Text
              id={group}
              grow
              variant="label"
              weight={group === 'total' ? 'semibold' : 'regular'}
              text={t('changes.breakdown.' + group)}
            />
            <ui.Text id={group + '-add'} variant="caption" tone="success" text={'+' + values.additions} />
            <ui.Text id={group + '-del'} variant="caption" tone="error" text={'−' + values.deletions} />
          </ui.Stack>
        ))}
    </ui.Stack>
  )
  const projection: Pick<SurfaceSnapshot, 'summaryRow' | 'summary' | 'summaryInline'> = supportsSummaryRow
    ? {
        summaryRow: {
          icon: { symbol: 'file-diff', tone: status.hasConflicts ? 'warning' : 'muted' },
          title,
          subtitle: base,
          label,
          trailing: [
            { text: '+' + additions, tone: 'success' },
            { text: '−' + deletions, tone: 'error' }
          ],
          actionRef: 'review',
          hint,
          ...(items.length > 0 && {
            menu: {
              label: t('changes.quick.title'),
              items: items.map((action) => ({
                id: action.id,
                label: t(action.labelKey) + ('count' in action && action.count ? ' (' + action.count + ')' : ''),
                actionRef: action.id
              }))
            }
          })
        }
      }
    : {
        summaryInline: { hint: { actionRef: 'review', content: hint } },
        summary: genUi(
          <ui.Row gap="xs" align="center">
            <ui.Button
              id="open"
              actionRef="review"
              grow
              basis="fill"
              align="start"
              size="sm"
              variant="ghost"
              label={label}>
              <ui.Row grow gap="xs" align="center" padding="xs">
                <ui.Icon
                  id="diff"
                  name="code"
                  symbol="file-diff"
                  size="sm"
                  tone={status.hasConflicts ? 'warning' : 'muted'}
                />
                <ui.Text id="title" shrink={false} text={title} variant="label" />
                <ui.Text id="base" grow basis="fill" truncate text={base} variant="caption" tone="muted" />
                <ui.Text id="add" shrink={false} variant="caption" tone="success" text={'+' + additions} />
                <ui.Text id="del" shrink={false} variant="caption" tone="error" text={'−' + deletions} />
              </ui.Row>
            </ui.Button>
            {items.length > 0 && (
              <ui.Menu id="actions" label={t('changes.quick.title')} compact>
                {items.map((action) => (
                  <ui.Button
                    id={action.id}
                    key={action.id}
                    actionRef={action.id}
                    label={t(action.labelKey) + ('count' in action && action.count ? ' (' + action.count + ')' : '')}
                  />
                ))}
              </ui.Menu>
            )}
          </ui.Row>
        )
      }
  return {
    ...projection,
    actions: [
      {
        kind: 'host',
        ref: 'review',
        request: { type: 'openDiffReview', sourceId, scopeId: comparison?.id ?? VCS_WORKING_SCOPE_ID }
      },
      ...items.map((action): SurfaceSnapshot['actions'][number] => {
        const { id: actionId, labelKey } = action
        if ('titleKey' in action)
          return {
            kind: 'host',
            ref: actionId,
            request: {
              type: 'openCommitDialog',
              sourceId,
              actionId,
              revision,
              target,
              count: working.length,
              labelKey,
              titleKey: action.titleKey
            }
          }
        return {
          kind: 'command',
          ref: actionId,
          form: revision,
          fields: [],
          prepare: async () => (signal) =>
            mutate(workspacePath, async (): Promise<SurfaceCommandResult> => {
              try {
                const result = await executeAction(
                  provider,
                  { workspacePath, actionId: action.id, target, revision },
                  signal
                )
                if (result.kind === 'success') return { status: 'success', message: t(result.labelKey) }
              } catch (error) {
                signal.throwIfAborted()
                if (
                  error instanceof PluginError &&
                  error.data &&
                  typeof error.data === 'object' &&
                  'labelKey' in error.data &&
                  typeof error.data.labelKey === 'string'
                )
                  return { status: 'failure', message: t(error.data.labelKey) }
                if (error instanceof GitCommandError && !error.timedOut && error.exitCode !== null)
                  return { status: 'failure', message: t('changes.toast.action_failed') }
              }
              return { status: 'unknown', message: t('changes.toast.action_failed') }
            })
        }
      })
    ]
  }
}
