# Agent Note: Dedicated image models in persistent chat

Status: proposed

English | [中文](2026-11-29-persistent-chat-image-turns.zh.md)

## Problem

The Paintings page and the `generate_image` tool let users generate images. Comparing several image models and refining a chosen result along separate chat branches requires selecting those models directly in chat.

## Proposal

Let users select dedicated image models for persistent chat turns. Reuse the image-generation service for requests and the existing chat stream for parallel runs, results, stopping, and persistence. Read explicit reference images first. When there is no attachment, a model that declares support for reference images can use the latest assistant image in the selected branch, subject to clear-context and message-window settings. Use model defaults for generation parameters.

## Alternatives considered

The `generate_image` tool is useful when a language model decides when to generate an image. Selecting the image model in chat lets users compare providers and choose which result to refine. Native image output and history in language-model APIs can be reviewed independently.

## Acceptance criteria

- AC1 — Two dedicated image models can answer the same prompt in a saved chat, with an image in each reply (verification: Electron)
- AC2 — Two successive edits use the preceding image on the selected branch, including after reopening the chat (verification: Electron)
- AC3 — A prompt with a reference image reaches the model's supported generation or edit protocol, or fails before making a provider request if unsupported (verification: unit)
- AC4 — Stopping ends the local turn, and a provider failure or empty result appears as an error (verification: unit)

## Risks

Some providers continue processing after local cancellation. Reference limits and generation parameters vary by model. Temporary chats and native multimodal chat protocols are outside this proposal.
