# Agent Note: Use reference images in Agent `generate_image` calls

Status: proposed

English | [中文](2026-12-20-agent-generate-image-reference.zh.md)

## Problem

In [#24160](https://github.com/CherryHQ/cherry-studio/issues/24160), a user wants to edit an attached picture without uploading it again in Paintings. Agent runtimes expose paths and sometimes attachment handles. The tool expects generated-image `FileEntry` IDs, exposes `image_ids` only for edit models and treats every image as an edit. This excludes models that accept references during generation. Dropping the image can turn an edit into a paid text-only request.

## Proposal

Register optional `image_ids` once on the reconfigurable `cherry-tools` MCP server, even if no model is configured. Describe the accepted references and instruct the Agent to supply the source for edits, report failures and never retry without the image. Resolve the configured model, capabilities and limits on every call.

On AI SDK V3, let `supportsImageInputs` honor an explicit `inputCapabilities.files` value, including false. Otherwise accept any of the image modality in `model.inputModalities`, an edit mode or a positive `modes.generate.maxInputImages`. For a supplied image without confirmed support, `validateImageInputs` must stop before file reads or provider calls. Return the localized `paintings.input_images_not_supported` message (“This model does not have confirmed support for reference images.”) and instruct the Agent to ask for a compatible model without retrying.

With images, `resolveMode` selects `edit` when available and `generate` otherwise. Keep the selected mode’s supported parameters. Use `modes.edit.maxInputImages` first, then `modes.generate.maxInputImages`. Reject overflow explicitly. An unspecified limit imposes no single-image cap. Prompt-only calls still require generation support when modes are declared.

The MCP handler supplies the session context for each reference. Authorize the complete request before sending any image.

- Match a handle or unique display name against `listAgentSessionAttachments(sessionId)`. For duplicate names request a handle or path.
- Resolve absolute paths and workspace-relative paths with `realpath`. Allow an exact current attachment target or a file within the canonical `workspacePath` or `agentDataPath` using the exact containment check `!isOutsidePath(path.relative(root, target))`. Reject other targets before reading content and omit private paths from errors.
- Accept a `FileEntry` ID only for a current attachment or an image generated on this connection for this session. Record successful outputs for subsequent edits. Require `image/*` and pass ordered base64 data URLs in `inputImages`.

Keep the renderer, Paintings composer, database, `packages/aiCore`, provider wire format and asynchronous jobs unchanged. Exclude SDK V4 file and mask probes and changes to the branch of [#21458](https://github.com/CherryHQ/cherry-studio/pull/21458).

## Alternatives considered

- **1A.** Use V3 on main with the capability semantics and translation key of #21458. Waiting for V4 would still leave session references unresolved.
- **2A.** Reuse `image_ids` for authorized paths, handles and IDs. A second field would introduce precedence rules. Unrestricted file lookup would expose unrelated files.
- **3A.** Keep the MCP field optional and validate in the handler. Hiding it at registration can block a later model switch or encourage omission of the source.
- **4A.** Resolve attachments in Agent MCP. Limit AI SDK `PaintingTool.ts` to shared capability checks and explicit errors. Assistant chat needs a separate decision on how to expose handles through its message protocol.

## Acceptance criteria

- AC1 — Dropping or pasting a picture in an Agent session and requesting an edit sends the same bytes by attachment path or handle in edit mode and returns the edited image in that session. (verification: unit + Electron)
- AC2 — A generate-only model with a reference limit such as `doubao-seedream-5-0-pro` receives the image in generate mode with `imageResolution` preserved. (verification: unit + Electron)
- AC3 — With a text-only model the user receives the localized explanation. Neither tool reads image content or calls the provider, and the Agent sends no text-only retry. (verification: unit + Electron)
- AC4 — Reject unattached images outside both roots, including images in sibling directories whose names differ from a root only by case on a case-sensitive volume. Reject traversal or symlinks to those images and IDs from other sessions. Do not read any image in the batch, reveal paths or contact the provider. (verification: unit + Electron)
- AC5 — Images inside either root and a previous output ID from this session work. Ambiguous names, non-images and excess inputs fail before dispatch. Multiple images retain their order when no limit is declared. (verification: unit)
- AC6 — Switching from text-only to image input and back on one connection changes the next call’s outcome without reconnecting. Supported prompt-only requests still work. (verification: unit)
- AC7 — Image modality alone enables references without registry modes. An explicit false file capability overrides positive signals and an explicit true enables inputs without them. (verification: unit)

## Risks

Reconcile overlapping tool, capability and locale changes when #21458 lands. Case folding can admit a distinct sibling directory on a case-sensitive volume. Lexical checks alone can miss symlink escapes and traversal. Connection-local output IDs may expire on reconnect. A stale schema can retain the previous model’s limit. Update the MCP schema assertions in `cherryBuiltinTools.test.ts` and `generateImageTool.test.ts` while preserving fixed-model checks. The implementation needs fault evidence there and in `PaintingTool.test.ts`. Documentation checks cannot establish how an Agent responds to instructions. Electron scenarios and provider behavior remain unverified.
