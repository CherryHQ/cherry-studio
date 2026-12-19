# Agent Note: GIF inputs for image editing

Status: implemented

English | [中文](2026-12-19-image-edit-gif-input.zh.md)

## Problem

In #28964 the SDK copied the GIF attachment's MIME type into the multipart image field. The edits endpoint rejected it with HTTP 400.

## Decision

Inspect base64 inputs before dispatch across image edit transports. Convert single-frame GIFs to PNG at the original dimensions. Reject multi-frame GIF, WebP and APNG with a localized error. Sharp reports GIF and WebP frame counts with the default page selection. Read the APNG frame count from acTL because Sharp omits it.

## Alternatives considered

Converting only the first frame silently loses animation. Rejecting every GIF also blocks static images that PNG can represent losslessly.

## Consequences

Job workflows share the restriction. Stored originals and remote URLs stay intact. The existing masked Nano Banana 3 rule still flattens transparency on the base image only.

## Verification

- Regression — `AiService.test.ts` checks the multipart PNG and mask for four CherryIN models and verifies zero requests for animations.
- Regression — `normalizeImageEditInputs.test.ts` checks pixels, transparency, mislabeled inputs and the per-frame pixel limit.
