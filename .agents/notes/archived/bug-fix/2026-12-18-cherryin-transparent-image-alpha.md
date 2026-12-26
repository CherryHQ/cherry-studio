# Agent Note: Preserve transparency in CherryIN attachments

Status: implemented

English | [中文](2026-12-18-cherryin-transparent-image-alpha.zh.md)

## Problem

In #28791, white text on a transparent PNG disappeared when CherryIN flattened it onto white. The resulting blank JPEG easily won a size comparison, including when the compressor compared it with a resized PNG.

## Decision

Use actual pixel opacity to decide whether JPEG is safe. Only consider PNG for transparent images that need resizing or transparent PNGs of at least 128 KiB. Keep the input whenever the encoded base64 does not shrink.

## Alternatives considered

Any fixed background can hide a matching foreground. Skipping JPEG for every image with an alpha channel would also exclude fully opaque RGBA screenshots.

## Consequences

Some transparent attachments cost more bandwidth. The compressor can still shrink uncompressed PNGs without losing contrast.

## Verification

- Regression — `fileProcessor.test.ts` checks foreground and background pixels, resized transparency and unchanged inputs.
- Regression — `cherryInImageCompression.test.ts` compares decoded CherryIN pixels and the original PNG bytes on OpenAI fallback.
