# Agent Note: Repair tool schema depth after provider rejection

Status: implemented

English | [中文](2026-12-18-tool-schema-depth.zh.md)

## Problem

A provider can reject an entire turn before selecting a tool because one input schema exceeds its nesting limit. An index such as `tools[9]` identifies a position in the submitted request. The tool at that position can change between requests.

## Decision

Use the rejected request to identify the tool and the provider's error to guide depth reduction. Apply the repair at the model boundary because `ai-retry` does not merge `tools` or `toolChoice`. Keep local validation intact. After two reductions, allow one omission with a warning only when the tool is unambiguous, absent from history and safe to remove under the current tool choice.

## Alternatives considered

A universal limit of 12 weakens schemas even on providers that accept them. Removing a tool on the first rejection can discard a capability that a shallower description would preserve.

## Consequences

Recovery costs additional requests. The model loses some constraints on deep arguments. Ambiguous or unsafe omissions leave the error visible.

## Verification

- Regression — `anthropicAgent.integration.test.ts` and `toolSchemaDepthRetry.test.ts` verify Work recovery, preservation of shallow tools and refusal to omit a tool on ambiguous evidence.
