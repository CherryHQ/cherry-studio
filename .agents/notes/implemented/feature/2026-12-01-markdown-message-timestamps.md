# Agent Note: Message timestamps in Markdown files

Status: implemented

English | [中文](2026-12-01-markdown-message-timestamps.zh.md)

## Problem

Readers of exported conversations could see who sent each message but could not recover its time from the Markdown headings. A timestamp on the filename describes the export itself. [Issue #13272](https://github.com/CherryHQ/cherry-studio/issues/13272)

## Decision

The Markdown file exporters for Chat and Work read `data.export.markdown.show_message_timestamp` once per export. The setting defaults to `false`. When enabled, the heading includes the message's stored `createdAt` in local time, formatted as `YYYY-MM-DD HH:mm`. Messages with an absent or unparseable creation time keep their existing heading.

## Alternatives considered

Enabling timestamps in the general Markdown serializer would also change clipboard content, Word documents and note integrations that use Markdown internally. File exporters explicitly request timestamped headings so each of those consumers can retain its existing output.

## Consequences

Existing exports keep their format until the user enables the option. Exporting the same conversation in a different local time zone can change the displayed clock time.

## Verification

- AC1 — The ExportService renderer tests check distinct message times, the default headings and a missing creation time with reasoning both on and off.
- AC2 — In Windows Electron, exporting the same topic with the setting on and then off produced timestamped headings and then the original headings again.
