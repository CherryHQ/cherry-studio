import { PluginScopeProvider } from '@renderer/hooks/plugins/pluginScope'
import type { PluginSettingsContribution, PluginTopicValuesProps } from '@renderer/utils/pluginUi'

import { usePluginTopicValues } from './usePluginTopicValues'

interface Props extends PluginTopicValuesProps {
  readonly pluginId: string
  readonly generation: number
  readonly source: PluginSettingsContribution['topicValues']
}

/** Passes on the current values by topic ID, from the plugin's own component or from its package. */
export function PluginTopicValues({ pluginId, generation, source: Source, children }: Props) {
  if (Source)
    return (
      <PluginScopeProvider pluginId={pluginId}>
        <Source>{children}</Source>
      </PluginScopeProvider>
    )
  return (
    <PublishedTopicValues pluginId={pluginId} generation={generation}>
      {children}
    </PublishedTopicValues>
  )
}

function PublishedTopicValues({ pluginId, generation, children }: Omit<Props, 'source'>) {
  return children(usePluginTopicValues(pluginId, generation))
}
