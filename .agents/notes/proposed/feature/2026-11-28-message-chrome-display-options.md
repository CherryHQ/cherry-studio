# Agent Note: Message chrome display options (avatar, provider name, background, timestamp)

Status: proposed

English | [中文](2026-11-28-message-chrome-display-options.zh.md)

## Problem

Users who want to tune how chat messages look beyond the existing font and message-style options must inject custom CSS ([#12917](https://github.com/CherryHQ/cherry-studio/issues/12917)). That path has a high barrier for non-technical users and breaks silently when component structure or class names change between releases, so every update can require re-debugging a personal stylesheet.

Some of that gap has since been closed by [#28861](https://github.com/CherryHQ/cherry-studio/pull/28861), which added a "Show message header" switch (`chat.message.show_header`), the display-only message preview under Settings, and the simplified presentation the Agent surface uses. That simplified presentation is its own mode rather than a third state of the header switch. Header-level hiding and a preview are therefore no longer open questions, and this Spec does not propose either of them again.

What remains open is granularity. One header switch cannot express the choices the issue actually asks for:

- hide only my avatar while keeping the model's, or the reverse;
- keep headers but drop the timestamps;
- show or hide the message background per side, including following the message style;
- show a provider name, which the message header does not render at all today (it renders author and model identity, not the provider).

Plain style always shows headers, so the header switch cannot reach these elements there either. For every one of them, custom CSS is still the only route, with the same breakage cost.

## Proposal

Extend the message preview that already exists in Settings rather than adding a second preview component: the same sample conversation gains the per-element controls, so a user sees the effect of each choice on a real message.

Seven independent preferences, all per side where the side matters:

- `chat.message.chrome.avatar.user` and `chat.message.chrome.avatar.assistant` — tri-state: `null` follows the simplified presentation, `true` shows the avatar, `false` hides it. Hiding an avatar removes its reserved space and keeps the rest of the header aligned; the author name is unaffected.
- `chat.message.chrome.background.user` and `chat.message.chrome.background.assistant` — tri-state: `null` follows the message style, `true` shows fill, `false` removes it. The default is `null`, so no style change writes a background preference. Plain has no fill; Bubble keeps the user fill. An explicit value wins across style changes and relaunch, and the preview offers a "Use message style" action that saves `null` back.
- `chat.message.chrome.provider_name` — assistant only, default off. Adds an optional provider label resolved from the reply's saved provider ID; missing metadata renders no label. Author and model labels are unchanged.
- `chat.message.chrome.timestamp.user` and `chat.message.chrome.timestamp.assistant` — tri-state: `null` follows the simplified presentation, `true` shows the timestamps, `false` hides them. They cover every timestamp the frame renders for that side, wherever the frame puts it.

Precedence, settled here so implementation does not have to guess. The message frame already decides, per message, whether the author line and the header are rendered at all; these preferences sit on top of that decision instead of replacing it:

- The saved `show_header` switch governs Bubble only. In Plain the switch is disabled and its saved value is kept, so Plain keeps its headers whatever the switch says. A chrome preference applies to the elements the surface actually renders, and it never restores an element the frame has decided not to render.
- Effective header and author visibility, not the saved switch, is the boundary. The frame derives it from the style, the side, multi-select mode, deliveries and grouped replies. Where it keeps a reduced header to tell messages apart — side-by-side replies, grouped replies that still need model identity, deliveries and their badge, multi-select and its checkbox — the elements it keeps go on rendering exactly as they do today, and the avatar and timestamp choices apply to what remains.
- Timestamps are rendered by the header and, in some styles, by the footer. A timestamp preference covers every timestamp the frame renders for that side, wherever the frame puts it.
- The simplified presentation is a separate mode, not another state of `show_header`: it suppresses author and model identity regardless of the switch. An explicitly set chrome preference wins over the simplified presentation, and an unset one follows it.
- The six side-specific choices are tri-state and default to `null`, the value that preserves today's rendering: `null` follows the surface, `true` is an explicit show and `false` an explicit hide. The provider label is a plain boolean that defaults to `false`, because a stored `true` is necessarily explicit. Because an unset choice is stored as `null` rather than as a boolean, a user who changes nothing sees no change under either presentation, and an explicit choice can never be confused with the default.

An explicit user fill uses `--chat-user`. There is no assistant fill token, so implementation may add `--chat-assistant` in the shared product-token registry, theme definitions and variable catalog, defaulting to `var(--chat-user)` in both themes; it must not introduce fill for an unset assistant choice. Both remain overridable by custom CSS. Keep existing DOM hooks stable: CSS can override presentation properties such as fill, but it cannot restore an element a visibility choice does not render, and this Spec does not promise otherwise.

Settings copy is added in all 18 locales at implementation time. Choices take effect immediately, without restart, and persist.

## Alternatives considered

- Ship only the header switch from [#28861](https://github.com/CherryHQ/cherry-studio/pull/28861): rejected. It covers header-level hiding and nothing the issue asks for at element level, which is why users still inject CSS.
- Build a separate preview component for these controls: rejected now that a display-only preview drawn by the chat's own components exists; a second one would drift from it.
- One master "compact messages" preset instead of independent choices: simpler, but the asks are independent per element and per side; a preset cannot express "hide only my avatar".
- Include spacing adjustment for the thinking and search components: deferred. Spacing is a numeric control needing design input, and mixing it in would hold the display families back.
- Treat the issue's "continuously open more options" ask as in scope: rejected; open-ended scope cannot be verified. New options get their own Specs.

## Acceptance criteria

- AC1 — The existing message preview in Settings carries the seven per-element choices (user/assistant avatar, user/assistant background, assistant provider label, user/assistant timestamp) instead of a second preview component, with keyboard operation and a discoverable way to restore a hidden element (verification: renderer)
- AC2 — Initial values preserve current rendering: avatars and timestamps as today, no provider label, background `null` following the style. Changing a choice updates the sample and the rendered conversation immediately, without restart, and persists across relaunch (verification: renderer)
- AC3 — Hiding an avatar removes its reserved space while header and body stay aligned and the author name remains; avatar and timestamp choices apply only to their own role, and system messages are unchanged (verification: renderer)
- AC4 — The optional assistant provider label shows the current provider name resolved from the reply's saved provider ID. An existing reply shows the new name after a provider rename and no label after the provider is deleted or when the ID or name cannot be resolved. Model and author labels are unchanged (verification: renderer)
- AC5 — Background preferences default to `null` and follow the style: user fill only in Bubble, no assistant fill. Explicit `true`/`false` wins across style changes and relaunch, and resetting to `null` restores inheritance. User fill uses `--chat-user`, explicit assistant fill uses `--chat-assistant` defaulting to `var(--chat-user)`, and layout is unchanged in every state (verification: renderer)
- AC6 — All new copy is present in the 18 locale files (verification: unit)
- AC7 — An explicitly set chrome preference wins over the simplified presentation and an unset one follows it, evaluated against the frame's effective header and author visibility: Plain keeps its headers with the saved switch off, grouped replies keep model identity, multi-select keeps its checkbox and hides the user author line, deliveries keep their badge, and no header-level preference renders an element the frame hides (verification: renderer)

## Risks

- Setting sprawl: seven choices add interaction complexity. Keeping them inside the existing preview, each with a visible and reversible effect, contains that; open-ended growth stays out of scope.
- Overlap with `show_header` and the simplified presentation: two mechanisms now govern the same pixels. AC7 settles the precedence against effective visibility, and the preview is where a user sees it.
- Interaction with custom CSS: a user stylesheet may conflict with a display choice. Keep DOM hooks stable, and do not claim CSS can restore an element that is not rendered.
- Per-surface drift: Agent and chat surfaces share the message frame components, so these choices apply to both; a surface that forks its message chrome must respect the same settings.
