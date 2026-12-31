# GenUI in plugin slots

For a layout issue, first identify the owner in the [slot layout decision](../../../../.agents/notes/implemented/architecture/2026-12-31-gen-ui-slot-layout.md).

- Adjust space shared by siblings in the host container. Keep document rendering in [SurfaceDocument](SurfaceDocument.tsx). Do not add another direct `GenUiRenderer` call site or override its descendants with selectors.
- Resolve shared sizing, wrapping and overflow in [the GenUI layout helpers](../../../../packages/ui/src/components/composites/gen-ui/layout.ts). Keep plugin IDs and label text out of layout decisions.
- Change content order and emphasis in the plugin's typed GenUI document. A packaged WebView owns its page CSS. Its styles do not apply to slots.
