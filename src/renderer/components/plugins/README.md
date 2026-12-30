# Renderer Plugin Bridges (`src/renderer/components/plugins/`)

The renderer owns [slot tokens and contribution types](../../utils/pluginUi.ts), [Agent slots](../../utils/agentPluginSlots.ts) and [React scopes](../../hooks/plugins/pluginScope.ts). The [surface adapter](surfaceModule.tsx) mounts contributions from a plugin Server. Workers send GenUI documents. Packaged pages run in a separate WebView.

## Rules

1. **Version control contracts** — [The adapter](versionControl/addVersionControls.tsx) binds published controls to the owner's typed RPC client. Render the [shared data](../../../../packages/protocol/src/domain/versionControl.ts) with native controls. Keep repository rules, choices, validation and diff scope IDs in the publishing package. Never import a plugin package into the renderer.
2. **Scope each contribution** — Keep `CherryPluginUiHostProvider` domain-neutral. `PluginScopeProvider` binds context keys, translations, caches, RPC and events to the publishing plugin. The scoped hooks read this binding. An inactive contribution cannot borrow the host page’s authority.
3. **Agent integration** — Keep [Agent providers and chat components](../../hooks/plugins/agentScope.ts) separate from the shared bridge. Only the renderer can mount these components. Keep slot tokens and providers out of the plugin SDK.
